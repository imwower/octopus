// 浏览器容器的唯一入口：拉起 Xvfb / Openbox / x11vnc / Chromium，并在 /run/octopus 下提供 NDJSON RPC 与 VNC 两个 Unix socket。
// 容器可能与账号容器共享网络命名空间，所以这里不打开任何 TCP 监听端口。
import { ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

const RUN_DIR = '/run/octopus';
const VNC_SOCK = `${RUN_DIR}/vnc.sock`;
const BRIDGE_SOCK = `${RUN_DIR}/bridge.sock`;
const DISPLAY = ':99';
const XAUTH = `${RUN_DIR}/Xauthority`;
const PROFILE = '/home/browser/profile';
const CHROME_ENV = {
  ...process.env,
  DISPLAY,
  XAUTHORITY: XAUTH,
  HOME: '/home/browser',
  XDG_CONFIG_HOME: '/home/browser/.config',
  XDG_CACHE_HOME: '/tmp/chrome-cache',
};
const OP_TIMEOUT_MS = 60_000;
const CONTROL_TIMEOUT_MS = 10_000;
const HEALTH_PROBE_TIMEOUT_MS = 5_000;
const NAV_COMMIT_TIMEOUT_MS = 15_000;
const NAV_TIMEOUT_MS = 30_000;
const VISIBILITY_PROBE_MS = 800;
const KILL_GRACE_MS = 2_000;
const SNAPSHOT_LIMIT = 40_000;
const SCREENSHOT_LIMIT = 8 * 1024 * 1024;
const MAX_CDP_FRAME_BYTES = 32 * 1024 * 1024;
const STDERR_RAW_LIMIT = 1024;
const STDERR_LINE_LIMIT = 400;
const STDERR_WINDOW_MS = 1000;
const STDERR_MAX_PER_WINDOW = 50;
const SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
const HEAVY_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.captureScreenshot',
  'Accessibility.getFullAXTree',
]);
const NAV_COMMIT_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.reload',
]);

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function delay(ms, { unref = false } = {}) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (unref) timer.unref();
  });
}

function buildChromeArgs(profileDir) {
  return [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--user-data-dir=${profileDir}`,
    '--window-position=0,0',
    '--window-size=1280,800',
    '--remote-debugging-pipe',
  ];
}

// ---------- Chromium stderr 脱敏与限流转发 ----------

function countChar(str, ch) {
  let count = 0;
  for (let i = 0; i < str.length; i++) if (str[i] === ch) count++;
  return count;
}

function redactUrlMatch(match, scheme) {
  let core = match;
  let suffix = '';
  while (core.length > 0) {
    const last = core.at(-1);
    if (last === ']' && countChar(core, '[') >= countChar(core, ']')) break;
    if (!/[),.;\]}]/.test(last)) break;
    suffix = last + suffix;
    core = core.slice(0, -1);
  }
  const lower = scheme.toLowerCase();
  if (lower === 'file' || lower === 'chrome-extension' || lower === 'devtools') {
    return `${lower}://[redacted]${suffix}`;
  }
  const isBlob = core.toLowerCase().startsWith('blob:');
  const rawUrl = isBlob ? core.slice(5) : core;
  const parsed = URL.parse(rawUrl);
  if (!parsed || !parsed.host) return `${lower}://[redacted]${suffix}`;
  return `${isBlob ? 'blob:' : ''}${parsed.protocol}//${parsed.host}${suffix}`;
}

export function sanitizeBrowserStderrLine(rawLine, maxLen = STDERR_LINE_LIMIT) {
  const input = typeof rawLine === 'string' ? rawLine : String(rawLine ?? '');
  const preTruncated = input.length > STDERR_RAW_LIMIT;
  let text = (preTruncated ? input.slice(0, STDERR_RAW_LIMIT) : input)
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (!text) return '';

  // 页面自身 console 输出可能带任意业务敏感数据，不写入容器日志。
  text = text.replace(/(:\bCONSOLE\(\d+\)\]).*$/, '$1 [page console omitted]');
  text = text.replace(/\bdata:[^\s"'<>]+/gi, 'data:[redacted]');
  text = text.replace(
    /\b(?:blob:)?(?:https?|wss?|ftp|file|chrome-extension|devtools)%3A%2F%2F[^\s"'<>()]+/gi,
    '[redacted-url]',
  );
  text = text.replace(/\b(?:blob:)?([a-z][a-z0-9+.-]*):\/\/[^\s"'<>]+/gi, redactUrlMatch);
  text = text.replace(
    /\b(set-cookie|cookie|authorization|proxy-authorization|x-api-key|x-auth-token)\s*[:=]\s*.*$/gi,
    '$1: [redacted]',
  );
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted-jwt]');
  text = text.replace(
    /(["']?\b[a-z0-9_.-]*(?:cookie|token|secret|password|passwd|pwd|credential|jwt|sid|session(?:[-_]?id)?|(?:api|access|private|client|auth)[-_]?key)[a-z0-9_.-]*["']?)\s*(?:=|:|%3D)\s*(?!\[redacted\b)("[^"]*"|'[^']*'|[^\s;,)"'&\]}]+)/gi,
    '$1=[redacted]',
  );

  if (text.length > maxLen) return `${text.slice(0, maxLen)}...[truncated]`;
  if (preTruncated) return `${text}...[truncated]`;
  return text;
}

export function forwardBrowserStderr(stream, writeLine = (line) => console.error(line), options = {}) {
  if (!stream) return;
  const maxLinesPerWindow = options.maxLinesPerWindow ?? STDERR_MAX_PER_WINDOW;
  const windowMs = options.windowMs ?? STDERR_WINDOW_MS;
  const maxLineLength = options.maxLineLength ?? STDERR_LINE_LIMIT;
  const now = options.now ?? Date.now;
  const prefix = options.prefix ?? '[chromium] ';

  const decoder = new StringDecoder('utf8');
  let lineBuf = '';
  let overflowed = false;
  let windowStart = now();
  let windowCount = 0;
  let suppressed = 0;
  let finished = false;

  const flushSuppressed = () => {
    if (suppressed > 0) {
      const count = suppressed;
      suppressed = 0;
      writeLine(`${prefix}... (${count} stderr lines suppressed)`);
    }
  };

  const emitRawLine = (raw, wasOverflowed) => {
    const clean = sanitizeBrowserStderrLine(raw, maxLineLength);
    if (!clean) return;
    const formatted = wasOverflowed && !clean.endsWith('...[truncated]')
      ? `${clean}...[truncated]`
      : clean;
    const ts = now();
    if (ts - windowStart >= windowMs) {
      flushSuppressed();
      windowStart = ts;
      windowCount = 0;
    }
    if (windowCount >= maxLinesPerWindow) {
      suppressed++;
      return;
    }
    windowCount++;
    writeLine(`${prefix}${formatted}`);
  };

  const appendSlice = (slice) => {
    if (!slice) return;
    const room = STDERR_RAW_LIMIT - lineBuf.length;
    if (room > 0) lineBuf += slice.slice(0, room);
    if (slice.length > room) overflowed = true;
  };

  const consumeText = (text) => {
    let start = 0;
    let nl;
    while ((nl = text.indexOf('\n', start)) !== -1) {
      appendSlice(text.slice(start, nl));
      const current = lineBuf;
      const wasOverflowed = overflowed;
      lineBuf = '';
      overflowed = false;
      emitRawLine(current, wasOverflowed);
      start = nl + 1;
    }
    if (start < text.length) appendSlice(text.slice(start));
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    const tail = decoder.end();
    if (tail) consumeText(tail);
    if (lineBuf) {
      const current = lineBuf;
      const wasOverflowed = overflowed;
      lineBuf = '';
      overflowed = false;
      emitRawLine(current, wasOverflowed);
    }
    flushSuppressed();
  };

  stream.on('error', () => {});
  stream.on('data', (chunk) => {
    consumeText(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  });
  stream.once('end', finish);
  stream.once('close', finish);
}

function formatErrorSummary(err) {
  const name = err instanceof Error && err.name ? err.name : 'Error';
  const code = typeof err?.code === 'string' ? ` (${err.code})` : '';
  const msg = sanitizeBrowserStderrLine(err instanceof Error ? err.message : String(err ?? ''));
  return msg ? `${name}${code}: ${msg}` : `${name}${code}`;
}

// ---------- 页面关闭串行保护 ----------

async function pageTargets(call) {
  const { targetInfos } = await call('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://') && !t.url.startsWith('chrome-extension://'));
}

function httpUrl(params) {
  const { url } = params;
  if (typeof url !== 'string' || !URL.canParse(url)) throw new RpcError('INVALID_PARAMS', 'url must be an http or https URL');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new RpcError('INVALID_PARAMS', 'url must be an http or https URL');
  return parsed.href;
}

function stringParam(params, name) {
  const value = params[name];
  if (typeof value !== 'string' || value === '') throw new RpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  return value;
}

export function createPageCloser(call, forget) {
  let closing = Promise.resolve();
  const acknowledged = new Set();
  return (params) => {
    // 并发关闭也要依次检查余页，否则两个调用都可能误以为还剩另一页。
    const result = closing.then(async () => {
      const pageId = stringParam(params, 'page_id');
      const targets = new Set((await pageTargets(call)).map(({ targetId }) => targetId));
      for (const id of acknowledged) if (!targets.has(id)) acknowledged.delete(id);
      if (!targets.has(pageId)) throw new RpcError('NOT_FOUND', 'unknown page_id');
      // closeTarget 已回执的页面可能还没从 getTargets 消失，不能算作保底页。
      if (![...targets].some((id) => id !== pageId && !acknowledged.has(id))) await call('Target.createTarget', { url: 'about:blank' });
      const { success } = await call('Target.closeTarget', { targetId: pageId });
      if (!success) throw new RpcError('CDP_ERROR', 'page did not close');
      acknowledged.add(pageId);
      forget(pageId);
      return { closed: true };
    });
    closing = result.then(() => {}, () => {});
    return result;
  };
}

// ---------- Chromium 进程组与 CDP 自愈桥 ----------

function pgidExists(pgid, killImpl) {
  try {
    killImpl(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function signalProcessGroup(child, detachedGroup, sig, killImpl) {
  if (detachedGroup && typeof child.pid === 'number' && child.pid > 0) {
    try {
      killImpl(-child.pid, sig);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(sig);
  } catch {}
}

export function createBrowserBridge(options = {}) {
  const profileDir = options.profileDir ?? PROFILE;
  const chromeBin = options.chromeBin ?? 'chromium';
  const chromeArgs = options.chromeArgs ?? buildChromeArgs(profileDir);
  const chromeEnv = options.chromeEnv ?? CHROME_ENV;
  const spawnImpl = options.spawnImpl ?? spawn;
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const opTimeoutMs = options.opTimeoutMs ?? OP_TIMEOUT_MS;
  const controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
  const healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? Math.min(HEALTH_PROBE_TIMEOUT_MS, controlTimeoutMs);
  const navCommitTimeoutMs = options.navCommitTimeoutMs ?? NAV_COMMIT_TIMEOUT_MS;
  const navTimeoutMs = options.navTimeoutMs ?? NAV_TIMEOUT_MS;
  const visibilityProbeMs = options.visibilityProbeMs ?? VISIBILITY_PROBE_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const logLine = options.logLine ?? ((line) => console.error(line));
  const stderrOptions = options.stderrOptions ?? {};

  let stopping = false;
  let currentInst = null;
  let launchingInst = null;
  let lingeringInst = null;
  let startupPromise = null;
  let cdpNextId = 1;
  let lifecycle = Promise.resolve();

  const logBridgeError = (msg) => logLine(`[bridge] ERROR ${msg}`);

  function runInLifecycle(fn) {
    const next = lifecycle.then(fn, fn);
    lifecycle = next.then(() => {}, () => {});
    return next;
  }

  function cleanSingletonLocks() {
    // 上一个实例确认退净后残留的单实例锁（多为悬空符号链接）会让新进程误以为已有浏览器在跑。
    for (const name of SINGLETON_FILES) rmSync(`${profileDir}/${name}`, { force: true });
  }

  function isGroupAlive(inst) {
    if (!inst.childExited) return true;
    if (inst.detachedGroup && typeof inst.child.pid === 'number' && inst.child.pid > 0) {
      return pgidExists(inst.child.pid, killImpl);
    }
    return false;
  }

  async function waitForProcessGroupExit(inst, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    if (!inst.childExited) {
      let timer;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      });
      try {
        await Promise.race([inst.exitPromise, timedOut]);
      } finally {
        clearTimeout(timer);
      }
    }
    while (isGroupAlive(inst) && Date.now() < deadline) {
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
    return !isGroupAlive(inst);
  }

  async function stopInstance(inst) {
    if (!inst) return true;
    try {
      inst.child.stdio?.[3]?.destroy();
    } catch {}
    let exited = !isGroupAlive(inst);
    if (!exited) {
      if (!inst.sigkillSent) {
        signalProcessGroup(inst.child, inst.detachedGroup, 'SIGTERM', killImpl);
        exited = await waitForProcessGroupExit(inst, killGraceMs);
      }
      if (!exited && isGroupAlive(inst)) {
        inst.sigkillSent = true;
        signalProcessGroup(inst.child, inst.detachedGroup, 'SIGKILL', killImpl);
        exited = await waitForProcessGroupExit(inst, killGraceMs);
      }
    }
    if (!exited) {
      lingeringInst = inst;
      return false;
    }
    if (lingeringInst === inst) lingeringInst = null;
    try {
      inst.child.stdio?.[4]?.destroy();
    } catch {}
    try {
      inst.child.stderr?.destroy();
    } catch {}
    return true;
  }

  function markInstanceDead(inst, reason, logError = true) {
    if (!inst || inst.dead) return false;
    inst.dead = true;
    if (currentInst === inst) currentInst = null;
    if (logError && !stopping) logBridgeError(`recycling chromium: ${sanitizeBrowserStderrLine(reason)}`);
    inst.pages.clear();
    inst.activePageId = null;
    const err = new RpcError('BROWSER_RESTARTED', 'browser restarted during the operation');
    for (const call of inst.pending.values()) {
      clearTimeout(call.timer);
      call.reject(err);
    }
    inst.pending.clear();
    for (const waiter of inst.waiters) waiter.cancel();
    inst.waiters.clear();
    inst.listeners.clear();
    return true;
  }

  function startInFlight(stopFirst = null) {
    if (startupPromise) {
      if (!stopFirst) return startupPromise;
      const prev = startupPromise;
      let chained;
      chained = prev.catch(() => {}).then(() => runInLifecycle(async () => {
        try {
          if (!(await stopInstance(stopFirst))) {
            if (!stopping) logBridgeError('chromium relaunch aborted: previous process group still alive');
            throw new RpcError('BROWSER_UNAVAILABLE', 'previous browser process group has not exited');
          }
          if (stopping) throw new RpcError('BROWSER_UNAVAILABLE', 'browser is shutting down');
          if (currentInst && !currentInst.dead && currentInst.ready) return currentInst;
          return await launchInstance();
        } finally {
          if (startupPromise === chained) startupPromise = null;
        }
      }));
      startupPromise = chained;
      return chained;
    }
    let active;
    active = runInLifecycle(async () => {
      try {
        if (stopFirst && !(await stopInstance(stopFirst))) {
          if (!stopping) logBridgeError('chromium relaunch aborted: previous process group still alive');
          throw new RpcError('BROWSER_UNAVAILABLE', 'previous browser process group has not exited');
        }
        if (stopping) throw new RpcError('BROWSER_UNAVAILABLE', 'browser is shutting down');
        if (currentInst && !currentInst.dead && currentInst.ready) return currentInst;
        return await launchInstance();
      } finally {
        if (startupPromise === active) startupPromise = null;
      }
    });
    startupPromise = active;
    return active;
  }

  function recycleInstance(inst, reason) {
    if (!markInstanceDead(inst, reason, true)) return;
    if (stopping) {
      void runInLifecycle(() => stopInstance(inst));
      return;
    }
    void startInFlight(inst).catch(() => {});
  }

  function failOrRecycleInstance(inst, reason) {
    if (stopping || inst.dead) return;
    if (!inst.ready) {
      inst.startupFailureReason ??= reason;
      markInstanceDead(inst, reason, false);
      return;
    }
    recycleInstance(inst, reason);
  }

  async function launchInstance() {
    if (stopping) throw new RpcError('BROWSER_UNAVAILABLE', 'browser is shutting down');
    if (lingeringInst && !(await stopInstance(lingeringInst))) {
      logBridgeError('chromium launch aborted: previous process group still alive');
      throw new RpcError('BROWSER_UNAVAILABLE', 'previous browser process group has not exited');
    }
    cleanSingletonLocks();
    const child = spawnImpl(chromeBin, chromeArgs, {
      env: chromeEnv,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    const detachedGroup = Boolean(
      child.detachedGroup ?? (typeof child.pid === 'number' && child.pid > 0 && child instanceof ChildProcess),
    );
    forwardBrowserStderr(child.stderr, logLine, stderrOptions);

    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const inst = {
      child,
      detachedGroup,
      childExited: child.exitCode !== null && child.exitCode !== undefined
        ? true
        : Boolean(child.signalCode),
      exitPromise,
      sigkillSent: false,
      ready: false,
      dead: false,
      startupFailureReason: null,
      healthProbePromise: null,
      pending: new Map(),
      listeners: new Set(),
      waiters: new Set(),
      // targetId -> CDP sessionId，只含经 new_page 创建且仍存活的页面
      pages: new Map(),
      // 当前置前的标签页；只用于 list_pages 的 active 标记
      activePageId: null,
      closePage: null,
      cdp(method, params = {}, sessionId = undefined, callOptions = undefined) {
        if (inst.dead || stopping) {
          return Promise.reject(new RpcError('BROWSER_RESTARTED', 'browser is restarting'));
        }
        const defaultTimeout = HEAVY_CDP_METHODS.has(method) ? navCommitTimeoutMs : controlTimeoutMs;
        const timeoutMs = callOptions?.timeoutMs ?? defaultTimeout;
        const recycleOnTimeout = callOptions?.recycleOnTimeout ?? true;
        const input = child.stdio?.[3];
        if (!input || input.destroyed || !input.writable) {
          failOrRecycleInstance(inst, 'CDP write pipe unavailable');
          return Promise.reject(new RpcError('BROWSER_RESTARTED', 'browser restarted during the operation'));
        }
        const id = cdpNextId++;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            inst.pending.delete(id);
            if (!recycleOnTimeout) {
              reject(new RpcError('TIMEOUT', `${method} timed out`));
              return;
            }
            if (NAV_COMMIT_CDP_METHODS.has(method)) {
              void probeControlPlane().then((healthy) => {
                if (healthy) {
                  reject(new RpcError('TIMEOUT', `${method} timed out`));
                  return;
                }
                failOrRecycleInstance(inst, `${method} timed out after ${timeoutMs}ms`);
                reject(new RpcError('BROWSER_RESTARTED', 'browser restarted after unresponsive control plane'));
              });
              return;
            }
            failOrRecycleInstance(inst, `${method} timed out after ${timeoutMs}ms`);
            reject(new RpcError('BROWSER_RESTARTED', 'browser restarted after unresponsive control plane'));
          }, timeoutMs);
          inst.pending.set(id, { resolve, reject, timer });
          const payload = `${JSON.stringify({ id, method, params, sessionId })}\0`;
          try {
            input.write(payload, (err) => {
              if (err && inst.pending.has(id)) {
                failOrRecycleInstance(inst, `CDP write failed (${err.code ?? 'write_error'})`);
              }
            });
          } catch (err) {
            failOrRecycleInstance(inst, `CDP write threw (${err?.code ?? 'write_error'})`);
          }
        });
      },
      // 超时、取消、页面提前分离或浏览器实例回收时均以 null 立即唤醒并清理定时器，避免未 await 时产生未捕获拒绝。
      waitEvent(sessionId, method, ms) {
        if (inst.dead || stopping) {
          return {
            promise: Promise.resolve(null),
            cancel() {},
          };
        }
        let cancel;
        const promise = new Promise((resolve) => {
          let settled = false;
          const done = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            inst.listeners.delete(listener);
            inst.waiters.delete(waiter);
            resolve(value);
          };
          const listener = (msg) => {
            if (msg.sessionId === sessionId && msg.method === method) {
              done(msg.params);
            } else if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId === sessionId) {
              done(null);
            }
          };
          const waiter = { cancel: () => done(null) };
          const timer = setTimeout(() => done(null), ms);
          inst.listeners.add(listener);
          inst.waiters.add(waiter);
          cancel = () => done(null);
        });
        return { promise, cancel };
      },
    };

    function probeControlPlane() {
      if (inst.dead || stopping) return Promise.resolve(false);
      if (!inst.healthProbePromise) {
        inst.healthProbePromise = inst.cdp('Target.getTargets', {}, undefined, {
          timeoutMs: healthProbeTimeoutMs,
          recycleOnTimeout: false,
        }).then(
          () => !inst.dead && !stopping,
          () => false,
        ).finally(() => {
          inst.healthProbePromise = null;
        });
      }
      return inst.healthProbePromise;
    }

    inst.closePage = createPageCloser(
      (method, params) => inst.cdp(method, params),
      (pageId) => {
        inst.pages.delete(pageId);
        if (inst.activePageId === pageId) inst.activePageId = null;
      },
    );

    if (inst.childExited) resolveExit();

    const onExit = (code, signal) => {
      inst.childExited = true;
      resolveExit();
      failOrRecycleInstance(inst, `chromium exited (${code ?? signal ?? 'unknown'})`);
    };
    child.once('exit', onExit);
    child.once('error', (err) => {
      inst.childExited = true;
      resolveExit();
      failOrRecycleInstance(inst, `chromium process error (${err?.code ?? 'error'})`);
    });

    launchingInst = inst;
    try {
      // ---------- CDP over --remote-debugging-pipe (fd 3 写入, fd 4 读出, 以 \0 分隔) ----------
      const input = child.stdio?.[3];
      const output = child.stdio?.[4];
      if (!input || !output) {
        throw new RpcError('BROWSER_UNAVAILABLE', 'browser failed to open CDP pipe');
      }

      const onPipeClosed = (why) => failOrRecycleInstance(inst, why);
      input.on('error', (err) => onPipeClosed(`CDP write pipe error (${err?.code ?? 'pipe'})`));
      input.once('close', () => onPipeClosed('CDP write pipe closed'));
      output.on('error', (err) => onPipeClosed(`CDP read pipe error (${err?.code ?? 'pipe'})`));
      output.once('end', () => onPipeClosed('CDP read pipe ended'));
      output.once('close', () => onPipeClosed('CDP read pipe closed'));

      output.setEncoding('utf8');
      let parts = [];
      let bufferedBytes = 0;
      output.on('data', (chunk) => {
        if (inst.dead) return;
        let end;
        while ((end = chunk.indexOf('\0')) !== -1) {
          const piece = chunk.slice(0, end);
          bufferedBytes += piece.length;
          if (bufferedBytes > MAX_CDP_FRAME_BYTES) {
            parts = [];
            bufferedBytes = 0;
            failOrRecycleInstance(inst, 'CDP frame exceeded size limit');
            return;
          }
          parts.push(piece);
          const raw = parts.join('');
          parts = [];
          bufferedBytes = 0;
          chunk = chunk.slice(end + 1);
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            failOrRecycleInstance(inst, 'invalid CDP JSON frame');
            return;
          }
          handleCdpMessage(inst, msg);
          if (inst.dead) return;
        }
        if (chunk) {
          bufferedBytes += chunk.length;
          if (bufferedBytes > MAX_CDP_FRAME_BYTES) {
            parts = [];
            bufferedBytes = 0;
            failOrRecycleInstance(inst, 'CDP frame exceeded size limit');
            return;
          }
          parts.push(chunk);
        }
      });

      await inst.cdp('Target.getTargets', {}, undefined, {
        timeoutMs: controlTimeoutMs,
        recycleOnTimeout: false,
      });
      if (stopping || inst.dead) {
        throw new RpcError('BROWSER_UNAVAILABLE', stopping ? 'browser is shutting down' : 'browser exited before ready');
      }
      inst.ready = true;
      currentInst = inst;
      return inst;
    } catch (err) {
      const detail = inst.startupFailureReason ?? formatErrorSummary(err);
      markInstanceDead(inst, detail, false);
      await stopInstance(inst);
      if (!stopping) {
        logBridgeError(`chromium startup failed: ${sanitizeBrowserStderrLine(detail)}`);
      }
      if (err instanceof RpcError && err.code === 'BROWSER_UNAVAILABLE') throw err;
      throw new RpcError('BROWSER_UNAVAILABLE', 'browser failed readiness check');
    } finally {
      if (launchingInst === inst) launchingInst = null;
    }
  }

  function handleCdpMessage(inst, msg) {
    if (inst.dead || typeof msg !== 'object' || msg === null) return;
    if (msg.id !== undefined) {
      const call = inst.pending.get(msg.id);
      if (!call) return;
      inst.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) call.reject(new RpcError('CDP_ERROR', String(msg.error.message ?? 'CDP error')));
      else call.resolve(msg.result);
      return;
    }
    if (msg.method === 'Target.detachedFromTarget') {
      for (const [targetId, sessionId] of inst.pages) {
        if (sessionId === msg.params?.sessionId) inst.pages.delete(targetId);
      }
    }
    for (const listener of [...inst.listeners]) listener(msg);
  }

  async function ensureChrome() {
    if (stopping) throw new RpcError('BROWSER_UNAVAILABLE', 'browser is shutting down');
    if (startupPromise) return startupPromise;
    if (currentInst && !currentInst.dead && currentInst.ready) return currentInst;
    return startInFlight();
  }

  async function evaluate(inst, sessionId, expression) {
    const { result, exceptionDetails } = await inst.cdp('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (exceptionDetails) throw new RpcError('CDP_ERROR', exceptionDetails.text);
    return result.value;
  }

  const pageInfo = (inst, sessionId) => evaluate(inst, sessionId, '({ url: location.href, title: document.title })');

  async function pageVisibility(inst, targetId) {
    let temporary;
    const probeOpts = { timeoutMs: visibilityProbeMs, recycleOnTimeout: false };
    try {
      const sessionId = inst.pages.get(targetId)
        ?? (temporary = (await inst.cdp('Target.attachToTarget', { targetId, flatten: true }, undefined, probeOpts)).sessionId);
      const { result } = await inst.cdp(
        'Runtime.evaluate',
        { expression: "document.hasFocus() ? 'focused' : document.visibilityState", returnByValue: true },
        sessionId,
        probeOpts,
      );
      return result.value;
    } catch {
      return null;
    } finally {
      if (temporary) void inst.cdp('Target.detachFromTarget', { sessionId: temporary }, undefined, probeOpts).catch(() => {});
    }
  }

  async function checkedPageId(inst, params) {
    const pageId = stringParam(params, 'page_id');
    if (!(await pageTargets((m, p) => inst.cdp(m, p))).some(({ targetId }) => targetId === pageId)) {
      throw new RpcError('NOT_FOUND', 'unknown page_id');
    }
    return pageId;
  }

  function sessionFor(inst, params) {
    const sessionId = inst.pages.get(stringParam(params, 'page_id'));
    if (!sessionId) throw new RpcError('NOT_FOUND', 'unknown page_id');
    return sessionId;
  }

  async function querySelector(inst, sessionId, selector) {
    const { root } = await inst.cdp('DOM.getDocument', { depth: 0 }, sessionId);
    const { nodeId } = await inst.cdp('DOM.querySelector', { nodeId: root.nodeId, selector }, sessionId);
    if (!nodeId) throw new RpcError('NOT_FOUND', `no element matches ${selector}`);
    return nodeId;
  }

  async function buildSnapshot(inst, sessionId) {
    const { nodes } = await inst.cdp('Accessibility.getFullAXTree', {}, sessionId);
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const lines = [];
    const walk = (node, depth) => {
      const role = node.role?.value ?? '';
      const name = node.name?.value ?? '';
      const value = node.value?.value ?? '';
      const shown = !node.ignored && role !== 'InlineTextBox' && Boolean(name || value !== '' || !['generic', 'none'].includes(role));
      if (shown) lines.push(`${'  '.repeat(depth)}${role}${name ? ` "${name}"` : ''}${value !== '' ? ` = "${value}"` : ''}`);
      for (const id of node.childIds ?? []) {
        const child = byId.get(id);
        if (child) walk(child, shown ? depth + 1 : depth);
      }
    };
    const root = nodes.find((node) => !node.parentId);
    if (root) walk(root, 0);
    const text = lines.join('\n');
    return text.length > SNAPSHOT_LIMIT ? `${text.slice(0, SNAPSHOT_LIMIT)}\n...[truncated]` : text;
  }

  // ---------- RPC methods ----------

  const methods = {
    async ping() {
      const inst = await ensureChrome();
      await inst.cdp('Target.getTargets');
      return { ok: true };
    },

    async new_page(params) {
      const url = httpUrl(params);
      const inst = await ensureChrome();
      const { targetId } = await inst.cdp('Target.createTarget', { url: 'about:blank' });
      try {
        const { sessionId } = await inst.cdp('Target.attachToTarget', { targetId, flatten: true });
        inst.pages.set(targetId, sessionId);
        await inst.cdp('Page.enable', {}, sessionId);
        const load = inst.waitEvent(sessionId, 'Page.loadEventFired', navTimeoutMs);
        try {
          const nav = await inst.cdp('Page.navigate', { url }, sessionId);
          if (nav.errorText) throw new RpcError('NAVIGATION_FAILED', nav.errorText);
          if (!(await load.promise) && (await evaluate(inst, sessionId, 'document.readyState')) === 'loading') {
            throw new RpcError('TIMEOUT', 'page load timed out');
          }
        } finally {
          load.cancel();
        }
        const info = await pageInfo(inst, sessionId);
        inst.activePageId = targetId;
        return { page_id: targetId, url: info.url, title: info.title, snapshot: await buildSnapshot(inst, sessionId) };
      } catch (err) {
        inst.pages.delete(targetId);
        if (!inst.dead) await inst.closePage({ page_id: targetId }).catch(() => {});
        throw err;
      }
    },

    async screenshot(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      await inst.cdp('Page.bringToFront', {}, sessionId);
      const options = { format: 'png', captureBeyondViewport: Boolean(params.full_page) };
      if (params.full_page) {
        const { cssContentSize } = await inst.cdp('Page.getLayoutMetrics', {}, sessionId);
        options.clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
      }
      const { data } = await inst.cdp('Page.captureScreenshot', options, sessionId);
      if (Buffer.byteLength(data, 'base64') > SCREENSHOT_LIMIT) {
        throw new RpcError('ARTIFACT_TOO_LARGE', 'screenshot exceeds 8 MiB');
      }
      return { page_id: params.page_id, png_base64: data };
    },

    async click(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const nodeId = await querySelector(inst, sessionId, stringParam(params, 'selector'));
      await inst.cdp('Page.bringToFront', {}, sessionId);
      await inst.cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
      const { model } = await inst.cdp('DOM.getBoxModel', { nodeId }, sessionId);
      const [x1, y1, x2, y2, x3, y3, x4, y4] = model.content;
      const x = (x1 + x2 + x3 + x4) / 4;
      const y = (y1 + y2 + y3 + y4) / 4;
      // 主框架的 frameId 与 targetId 相同；点击触发了主框架加载才等 load
      let navigating = false;
      const onStart = (msg) => {
        if (msg.sessionId === sessionId && msg.method === 'Page.frameStartedLoading' && msg.params?.frameId === params.page_id) navigating = true;
      };
      inst.listeners.add(onStart);
      const load = inst.waitEvent(sessionId, 'Page.loadEventFired', navTimeoutMs);
      try {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await inst.cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
        }
        await delay(500);
        if (navigating) await load.promise;
      } finally {
        inst.listeners.delete(onStart);
        load.cancel();
      }
      const info = await pageInfo(inst, sessionId);
      return { page_id: params.page_id, url: info.url, title: info.title };
    },

    async type(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const nodeId = await querySelector(inst, sessionId, stringParam(params, 'selector'));
      if (typeof params.text !== 'string') throw new RpcError('INVALID_PARAMS', 'text must be a string');
      await inst.cdp('Page.bringToFront', {}, sessionId);
      await inst.cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
      await inst.cdp('DOM.focus', { nodeId }, sessionId);
      await inst.cdp('Input.insertText', { text: params.text }, sessionId);
      return { page_id: params.page_id };
    },

    async snapshot(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const info = await pageInfo(inst, sessionId);
      return { page_id: params.page_id, url: info.url, title: info.title, snapshot: await buildSnapshot(inst, sessionId) };
    },

    async scroll(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      await inst.cdp('Page.bringToFront', {}, sessionId);
      if (typeof params.selector === 'string' && params.selector !== '') {
        const nodeId = await querySelector(inst, sessionId, params.selector);
        await inst.cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
      } else {
        const amount = typeof params.amount === 'number' && Number.isFinite(params.amount) ? Math.max(1, Math.min(10000, Math.trunc(params.amount))) : 600;
        const dir = params.direction ?? 'down';
        const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
        const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
        await evaluate(inst, sessionId, `window.scrollBy(${dx}, ${dy})`);
      }
      const pos = await evaluate(inst, sessionId, '({ scroll_x: Math.round(window.scrollX), scroll_y: Math.round(window.scrollY) })');
      return { page_id: params.page_id, scroll_x: pos.scroll_x, scroll_y: pos.scroll_y };
    },

    async wait_for(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const timeoutMs = typeof params.timeout_ms === 'number' && Number.isFinite(params.timeout_ms)
        ? Math.max(100, Math.min(30_000, Math.trunc(params.timeout_ms))) : 10_000;
      const selector = typeof params.selector === 'string' && params.selector !== '' ? params.selector : null;
      const state = params.state ?? 'visible';
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const ok = selector
          ? await evaluate(inst, sessionId, `(() => {
              const el = document.querySelector(${JSON.stringify(selector)});
              if (${JSON.stringify(state)} === 'detached') return !el;
              if (!el) return false;
              if (${JSON.stringify(state)} === 'attached') return true;
              const visible = typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : el.offsetParent !== null;
              return ${JSON.stringify(state)} === 'hidden' ? !visible : visible;
            })()`)
          : await evaluate(inst, sessionId, "document.readyState === 'complete'");
        if (ok) return { page_id: params.page_id, matched: true };
        if (Date.now() >= deadline) throw new RpcError('TIMEOUT', selector ? `wait_for timed out for ${selector}` : 'wait_for timed out');
        await delay(100);
      }
    },

    async press(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const key = stringParam(params, 'key');
      await inst.cdp('Page.bringToFront', {}, sessionId);
      if (typeof params.selector === 'string' && params.selector !== '') {
        const nodeId = await querySelector(inst, sessionId, params.selector);
        await inst.cdp('DOM.scrollIntoViewIfNeeded', { nodeId }, sessionId);
        await inst.cdp('DOM.focus', { nodeId }, sessionId);
      }
      const modBits = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.reduce((acc, m) => acc | (modBits[m] ?? 0), 0) : 0;
      const keyCodes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Space: 32, ' ': 32 };
      const code = keyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
      const text = key === 'Enter' ? '\r' : key.length === 1 && modifiers === 0 ? key : undefined;
      await inst.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...(text ? { text } : {}) }, sessionId);
      await inst.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }, sessionId);
      await delay(150);
      const info = await pageInfo(inst, sessionId);
      return { page_id: params.page_id, url: info.url, title: info.title };
    },

    async navigate(params) {
      const inst = await ensureChrome();
      const sessionId = sessionFor(inst, params);
      const action = stringParam(params, 'action');
      await inst.cdp('Page.bringToFront', {}, sessionId);
      if (action === 'reload') {
        const load = inst.waitEvent(sessionId, 'Page.loadEventFired', navTimeoutMs);
        try {
          await inst.cdp('Page.reload', {}, sessionId);
          await load.promise;
        } finally {
          load.cancel();
        }
      } else if (action === 'back' || action === 'forward') {
        const { currentIndex, entries } = await inst.cdp('Page.getNavigationHistory', {}, sessionId);
        const targetIndex = action === 'back' ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex < 0 || targetIndex >= entries.length) {
          const info = await pageInfo(inst, sessionId);
          return { page_id: params.page_id, url: info.url, title: info.title };
        }
        const started = inst.waitEvent(sessionId, 'Page.frameStartedLoading', 1500);
        const sameDoc = inst.waitEvent(sessionId, 'Page.navigatedWithinDocument', 1500);
        const load = inst.waitEvent(sessionId, 'Page.loadEventFired', navTimeoutMs);
        try {
          await inst.cdp('Page.navigateToHistoryEntry', { entryId: entries[targetIndex].id }, sessionId);
          const first = await Promise.race([
            sameDoc.promise.then((ev) => (ev ? 'same' : null)),
            started.promise.then((ev) => (ev ? 'load' : null)),
          ]);
          if (first === 'load') await load.promise;
        } finally {
          started.cancel();
          sameDoc.cancel();
          load.cancel();
        }
      } else {
        throw new RpcError('INVALID_PARAMS', `invalid action ${action}`);
      }
      const info = await pageInfo(inst, sessionId);
      return { page_id: params.page_id, url: info.url, title: info.title };
    },

    async list_pages() {
      const inst = await ensureChrome();
      const targets = await pageTargets((m, p) => inst.cdp(m, p));
      const visibility = await Promise.all(targets.map(({ targetId }) => Promise.race([
        pageVisibility(inst, targetId),
        delay(visibilityProbeMs, { unref: true }).then(() => null),
      ])));
      // 两个窗口可以同时可见，只有拿到焦点的窗口才在前景。
      inst.activePageId = targets[visibility.indexOf('focused')]?.targetId
        ?? targets.find((t, i) => t.targetId === inst.activePageId && visibility[i] === 'visible')?.targetId
        ?? targets[visibility.indexOf('visible')]?.targetId
        ?? targets.find((t) => t.targetId === inst.activePageId)?.targetId
        ?? targets.at(-1)?.targetId ?? null;
      return {
        pages: targets.map((t) => ({
          page_id: t.targetId,
          title: t.title,
          url: t.url,
          active: t.targetId === inst.activePageId,
        })),
      };
    },

    async activate_page(params) {
      const inst = await ensureChrome();
      const targetId = await checkedPageId(inst, params);
      await inst.cdp('Target.activateTarget', { targetId });
      inst.activePageId = targetId;
      return { activated: true };
    },

    async close_page(params) {
      const inst = await ensureChrome();
      return inst.closePage(params);
    },
  };

  async function dispatch(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return { id: null, error: { code: 'PARSE_ERROR', message: 'request is not valid JSON' } };
    }
    if (typeof request !== 'object' || request === null) {
      return { id: null, error: { code: 'INVALID_REQUEST', message: 'request must be a JSON object' } };
    }
    const id = request.id ?? null;
    let timer;
    try {
      const { method } = request;
      if (typeof method !== 'string' || !Object.hasOwn(methods, method)) throw new RpcError('UNKNOWN_METHOD', `unknown method ${method}`);
      const params = request.params ?? {};
      if (typeof params !== 'object' || Array.isArray(params)) throw new RpcError('INVALID_PARAMS', 'params must be an object');
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new RpcError('TIMEOUT', `${method} timed out`)), opTimeoutMs);
      });
      return { id, result: await Promise.race([methods[method](params), timeout]) };
    } catch (err) {
      if (err instanceof RpcError) return { id, error: { code: err.code, message: err.message } };
      logBridgeError(`rpc ${typeof request?.method === 'string' ? request.method : 'dispatch'} failed: ${formatErrorSummary(err)}`);
      return { id, error: { code: 'INTERNAL', message: 'internal error' } };
    } finally {
      clearTimeout(timer);
    }
  }

  async function start() {
    await ensureChrome();
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    const active = currentInst;
    const launching = launchingInst;
    if (active) markInstanceDead(active, 'shutdown', false);
    if (launching && launching !== active) markInstanceDead(launching, 'shutdown', false);
    await runInLifecycle(async () => {
      for (const inst of new Set([active, launching, currentInst, lingeringInst])) {
        if (inst) {
          markInstanceDead(inst, 'shutdown', false);
          await stopInstance(inst);
        }
      }
    });
  }

  return { start, stop, dispatch };
}

// ---------- serve ----------

let stopping = false;
let server = null;
let xvfb = null;
let openbox = null;
let x11vnc = null;
let bridge = null;

async function serve() {
  process.on('SIGTERM', () => { void shutdown(0); });
  process.on('SIGINT', () => { void shutdown(0); });

  mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  chmodSync(RUN_DIR, 0o700);
  rmSync(VNC_SOCK, { force: true });
  rmSync(BRIDGE_SOCK, { force: true });
  // 非 root 运行时 Xvfb 自己建不出 1777 的目录
  if (mkdirSync('/tmp/.X11-unix', { recursive: true })) chmodSync('/tmp/.X11-unix', 0o1777);
  rmSync('/tmp/.X99-lock', { force: true });

  const authority = [Buffer.from([0xff, 0xff, 0, 0])];
  for (const field of [Buffer.from(DISPLAY.slice(1)), Buffer.from('MIT-MAGIC-COOKIE-1'), randomBytes(16)]) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(field.length);
    authority.push(length, field);
  }
  rmSync(XAUTH, { force: true });
  writeFileSync(XAUTH, Buffer.concat(authority), { mode: 0o600, flag: 'wx' });
  xvfb = spawnCritical('Xvfb', [DISPLAY, '-screen', '0', '1280x800x24', '-nolisten', 'tcp', '-auth', XAUTH]);
  await waitForPath('/tmp/.X11-unix/X99');
  openbox = spawn('openbox', [], { env: CHROME_ENV, stdio: 'ignore' });
  openbox.once('error', (err) => {
    openbox = null;
    if (!stopping) console.error(`[bridge] ERROR openbox failed (${err.code ?? 'error'})`);
  });
  openbox.once('exit', (code, signal) => { if (!stopping) console.error(`[bridge] ERROR openbox exited (${code ?? signal})`); });
  // -rfbport 0 只关掉 IPv4，libvncserver 仍会在 IPv6 上监听 5900（-noipv6 也挡不住），需要 -rfbportv6 -1
  x11vnc = spawnCritical('x11vnc', [
    '-display', DISPLAY, '-auth', XAUTH, '-rfbport', '0', '-rfbportv6', '-1', '-unixsock', VNC_SOCK,
    '-forever', '-shared', '-nopw', '-noxdamage',
  ]);
  await waitForPath(VNC_SOCK);
  bridge = createBrowserBridge();
  await bridge.start();

  server = net.createServer({ allowHalfOpen: true }, (socket) => handleConnection(socket, bridge));
  await new Promise((resolve, reject) => server.once('error', reject).listen(BRIDGE_SOCK, resolve));
  chmodSync(BRIDGE_SOCK, 0o600);
}

function spawnCritical(cmd, args) {
  const child = spawn(cmd, args, { stdio: 'ignore' });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    console.error(`[bridge] ERROR ${cmd} exited (${code ?? signal})`);
    void shutdown(1);
  });
  return child;
}

async function waitForPath(path) {
  for (let i = 0; i < 200 && !stopping; i++) {
    if (existsSync(path)) return;
    await delay(50);
  }
  throw new Error(`${path} did not appear`);
}

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  server?.close();
  await bridge?.stop();
  const alive = [x11vnc, openbox, xvfb].filter((c) => c && c.exitCode === null && c.signalCode === null);
  const exited = Promise.all(alive.map((c) => new Promise((resolve) => c.once('exit', resolve))));
  for (const c of alive) c.kill('SIGTERM');
  await Promise.race([exited, delay(5000, { unref: true })]);
  for (const c of alive) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  rmSync(BRIDGE_SOCK, { force: true });
  rmSync(VNC_SOCK, { force: true });
  process.exit(code);
}

// 客户端半关闭（stdin 结束）后仍把未完成请求的响应写完再关闭连接
function handleConnection(socket, activeBridge) {
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  let buffer = '';
  let inflight = 0;
  let ended = false;
  const finish = () => {
    if (ended && inflight === 0) socket.end();
  };
  const take = (line) => {
    if (!line.trim()) return;
    inflight++;
    activeBridge.dispatch(line).then((response) => {
      if (socket.writable) socket.write(`${JSON.stringify(response)}\n`);
      inflight--;
      finish();
    });
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      take(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  });
  socket.on('end', () => {
    take(buffer);
    buffer = '';
    ended = true;
    finish();
  });
}

// ---------- rpc / vnc: 把 stdin/stdout 原样接到容器内的 Unix socket ----------

function forward(path) {
  const socket = net.connect(path);
  socket.on('error', (err) => {
    console.error(`[bridge] ERROR ${sanitizeBrowserStderrLine(err.message)}`);
    process.exit(1);
  });
  socket.on('connect', () => {
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
  socket.on('close', () => process.stdout.write('', () => process.exit(0)));
  process.stdout.on('error', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, flag] = process.argv.slice(2);
  if (command === 'serve' && flag === '--service') {
    serve().catch((err) => {
      console.error(`[bridge] ERROR serve failed: ${formatErrorSummary(err)}`);
      void shutdown(1);
    });
  } else if (command === 'rpc') {
    forward(BRIDGE_SOCK);
  } else if (command === 'vnc') {
    forward(VNC_SOCK);
  } else {
    console.error('usage: bridge.mjs serve --service | rpc | vnc');
    process.exit(2);
  }
}
