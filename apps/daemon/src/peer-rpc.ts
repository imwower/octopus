import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';

export const PEER_WS = '/node/v1/ws';
export const PEER_MAX_FRAME = 1024 * 1024;
const timeoutMs = 4_000;
export class PeerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
export const peerOffline = () => new PeerError(503, 'PEER_OFFLINE', '节点离线或已停用');
const remoteError = z.object({ code: z.int().min(400).max(599), message: z.string(), data: z.object({ code: z.string() }) });
const frame = z.object({ jsonrpc: z.literal('2.0'), id: z.uuid(), method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional(), error: remoteError.optional() });

export function peerRpc(ws: WebSocket, dispatch: (method: string, params: unknown) => unknown, report: () => void) {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: unknown): void }>();
  const send = (value: object) => ws.send(JSON.stringify({ jsonrpc: '2.0', ...value }));
  ws.on('message', async (raw, binary) => {
    if (binary) return ws.close(1003);
    let value: unknown;
    try { value = JSON.parse(raw.toString()); } catch { return ws.close(1007); }
    const parsed = frame.safeParse(value);
    if (!parsed.success) return ws.close(1007);
    const { id, method, params, result, error } = parsed.data;
    if (method === undefined) {
      const call = pending.get(id);
      if (error) call?.reject(new PeerError(error.code, error.data.code, error.message));
      else call?.resolve(result);
      return;
    }
    try {
      const result = await dispatch(method, params);
      if (ws.readyState === WebSocket.OPEN) send({ id, result });
    } catch (e) {
      if (!(e instanceof PeerError)) report();
      const failure = e instanceof PeerError ? e : new PeerError(500, 'PEER_FAILURE', '节点处理失败');
      if (ws.readyState === WebSocket.OPEN) send({ id, error: { code: failure.status, message: failure.message, data: { code: failure.code } } });
    }
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    for (const call of pending.values()) call.reject(new PeerError(502, 'PEER_UNCERTAIN', '连接中断，未收到节点确认'));
  });
  return {
    ws,
    notify(method: string, params: unknown) {
      if (ws.readyState === WebSocket.OPEN) send({ id: randomUUID(), method, params });
    },
    call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
      if (ws.readyState !== WebSocket.OPEN) return Promise.reject(peerOffline());
      if (signal?.aborted) return Promise.reject(signal.reason);
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const fail = (error: unknown) => { clean(); reject(error); };
        const timeout = setTimeout(() => fail(new PeerError(502, 'PEER_UNCERTAIN', '未收到节点确认')), timeoutMs);
        const abort = () => fail(signal?.reason);
        function clean() { clearTimeout(timeout); signal?.removeEventListener('abort', abort); pending.delete(id); }
        pending.set(id, { resolve: value => { clean(); resolve(value); }, reject: fail });
        signal?.addEventListener('abort', abort, { once: true });
        try { send({ id, method, params }); } catch { fail(new PeerError(502, 'PEER_UNCERTAIN', '未收到节点确认')); }
      });
    },
  };
}
export type PeerRpc = ReturnType<typeof peerRpc>;
