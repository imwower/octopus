import { protocolFailure } from './turn-failure.ts';
import type { Readable, Writable } from 'node:stream';

const DEFAULT_MAX_LINE = 4 * 1024 * 1024;
const ERR_CLOSED = 'JSON-RPC transport closed';
const ERR_LINE_LIMIT = 'JSON-RPC line limit exceeded';
const ERR_ABORTED = 'JSON-RPC request aborted';

export class JsonRpcError extends Error {
  readonly code: number;

  constructor(code: number, message = `JSON-RPC error ${code}`) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
  }
}

export interface JsonRpc {
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  notify(method: string, params?: unknown): void;
  on(method: string, handler: (params: unknown) => void): () => void;
  onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void;
  readonly closed: Promise<void>;
  readonly closedSignal: AbortSignal;
  close(): void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

export function createJsonRpc(
  io: { stdin: Writable; stdout: Readable },
  o: { jsonrpcField: boolean; maxLine?: number },
): JsonRpc {
  const maxLine = o.maxLine ?? DEFAULT_MAX_LINE;
  if (!Number.isInteger(maxLine) || maxLine <= 0) throw new RangeError('Invalid maxLine');

  let nextId = 0;
  let isClosed = false;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;

  const pending = new Map<string | number, PendingRequest>();
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  let requestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;

  const closing = new AbortController();
  let resolveClosed!: () => void;
  const closed = new Promise<void>(resolve => {
    resolveClosed = resolve;
  });

  function frame(payload: Record<string, unknown>): string {
    return JSON.stringify(o.jsonrpcField ? { jsonrpc: '2.0', ...payload } : payload) + '\n';
  }

  function writeMessage(payload: Record<string, unknown>): boolean {
    if (isClosed) return false;
    try {
      io.stdin.write(frame(payload));
      return true;
    } catch {
      shutdown(ERR_CLOSED);
      return false;
    }
  }

  function shutdown(reason: string): void {
    if (isClosed) return;
    isClosed = true;
    lineChunks = [];
    lineBytes = 0;

    io.stdout.off('data', onData);
    io.stdout.off('end', onStreamClosed);
    io.stdout.off('close', onStreamClosed);
    // 'error' 监听保留到流被回收：子进程退出后排队的写入可能稍后才报 EPIPE，没有监听会成为未捕获异常，使 daemon 崩溃。

    closing.abort();
    resolveClosed();

    const err = new Error(reason);
    for (const entry of pending.values()) {
      entry.cleanup?.();
      entry.reject(err);
    }
    pending.clear();

    try {
      io.stdin.end();
    } catch {
      // Ignore write-after-end / broken pipe during shutdown.
    }
  }

  function handleMessage(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const hasId = 'id' in msg && msg.id !== null && msg.id !== undefined && (typeof msg.id === 'number' || typeof msg.id === 'string');
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    if (hasId && !method) {
      const id = msg.id as string | number;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      entry.cleanup?.();
      if ('error' in msg && msg.error !== null && msg.error !== undefined) {
        const rawErr = msg.error as Record<string, unknown>;
        const code = typeof rawErr.code === 'number' ? rawErr.code : -32603;
        entry.reject(new JsonRpcError(code, protocolFailure(rawErr)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasId && method) {
      const id = msg.id as string | number;
      if (!requestHandler) {
        writeMessage({ id, error: { code: -32601, message: 'Method not found' } });
        return;
      }
      const handler = requestHandler;
      Promise.resolve()
        .then(() => handler(method, msg.params))
        .then(
          result => {
            writeMessage({ id, result: result === undefined ? null : result });
          },
          err => {
            const code = typeof (err as { code?: unknown })?.code === 'number'
              ? (err as { code: number }).code
              : -32603;
            writeMessage({ id, error: { code, message: 'Request failed' } });
          },
        );
      return;
    }

    if (method) {
      const set = listeners.get(method);
      if (!set) return;
      for (const fn of [...set]) {
        try {
          fn(msg.params);
        } catch {
          // Isolate notification handler failures from the transport loop.
        }
      }
    }
  }

  function onData(chunk: Buffer | string): void {
    if (isClosed) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let offset = 0;
    while (offset < buf.length && !isClosed) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const part = offset === 0 ? buf : buf.subarray(offset);
        lineBytes += part.length;
        if (lineBytes > maxLine) {
          shutdown(ERR_LINE_LIMIT);
          return;
        }
        lineChunks.push(part);
        return;
      }
      const part = buf.subarray(offset, nl);
      if (lineBytes + part.length > maxLine) {
        shutdown(ERR_LINE_LIMIT);
        return;
      }
      const full = lineChunks.length === 0
        ? part
        : Buffer.concat([...lineChunks, part], lineBytes + part.length);
      lineChunks = [];
      lineBytes = 0;
      offset = nl + 1;

      const withoutCr = full.length > 0 && full[full.length - 1] === 0x0d
        ? full.subarray(0, full.length - 1)
        : full;
      handleMessage(withoutCr.toString('utf8'));
    }
  }

  function onStreamClosed(): void {
    shutdown(ERR_CLOSED);
  }

  io.stdout.on('data', onData);
  io.stdout.on('end', onStreamClosed);
  io.stdout.on('close', onStreamClosed);
  io.stdout.on('error', onStreamClosed);
  io.stdin.on('error', onStreamClosed);

  return {
    request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> {
      if (isClosed) return Promise.reject(new Error(ERR_CLOSED));
      if (signal?.aborted) {
        const err = new Error(ERR_ABORTED);
        err.name = 'AbortError';
        return Promise.reject(err);
      }

      const id = ++nextId;
      return new Promise<T>((resolve, reject) => {
        const entry: PendingRequest = {
          resolve: value => resolve(value as T),
          reject,
        };
        if (signal) {
          const onAbort = () => {
            if (!pending.delete(id)) return;
            const err = new Error(ERR_ABORTED);
            err.name = 'AbortError';
            reject(err);
          };
          signal.addEventListener('abort', onAbort, { once: true });
          entry.cleanup = () => signal.removeEventListener('abort', onAbort);
        }
        pending.set(id, entry);
        const payload = params === undefined ? { id, method } : { id, method, params };
        writeMessage(payload);
      });
    },

    notify(method: string, params?: unknown): void {
      const payload = params === undefined ? { method } : { method, params };
      writeMessage(payload);
    },

    on(method: string, handler: (params: unknown) => void): () => void {
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
        if (set?.size === 0) listeners.delete(method);
      };
    },

    onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
      requestHandler = handler;
    },

    closed,
    closedSignal: closing.signal,

    close(): void {
      shutdown(ERR_CLOSED);
    },
  };
}
