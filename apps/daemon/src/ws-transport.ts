import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import { connectorEventFrame, type ConnectorEvent } from './events.ts';

const CONNECT_TIMEOUT_MS = 2_000;
const IDLE_TIMEOUT_MS = 30_000;

const responseFrame = z.object({
  type: z.literal('http_response'),
  id: z.string(),
  status: z.number().int().min(100).max(599),
  body: z.unknown().optional(),
});
type ResponseFrame = z.infer<typeof responseFrame>;
type RequestFrame = {
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  body: unknown;
  event_context?: { chain_id: string; depth: number };
};

export type EventHandleResult = boolean | { ok: boolean; retire?: boolean };

type Peer = {
  key: string;
  socket: WebSocket;
  connected: Promise<void>;
  apps: Set<string>;
  pending: Map<string, (response?: ResponseFrame) => void>;
  inUse: number;
  onEvent?: (frame: ConnectorEvent) => EventHandleResult | Promise<EventHandleResult>;
  timer: NodeJS.Timeout;
};

export class WsInterrupted extends Error {}

export function createWsTransport(maxPayload: number, onConnectFailed?: () => void) {
  const peers = new Map<string, Peer>();
  const apps = new Map<string, Peer>();
  const shutdown = new AbortController();

  function retire(peer: Peer) {
    if (peers.get(peer.key) !== peer) return;
    peers.delete(peer.key);
    for (const app of peer.apps) if (apps.get(app) === peer) apps.delete(app);
    clearTimeout(peer.timer);
    for (const complete of peer.pending.values()) complete();
    peer.socket.terminate();
  }

  function connect(key: string, url: URL, protocol: string, auth: Record<string, string>) {
    const headers = Object.fromEntries(Object.entries(auth).filter(([name]) => name !== 'origin'));
    const socket = new WebSocket(url, protocol, { headers, maxPayload, perMessageDeflate: false });
    const connected = Promise.withResolvers<void>();
    const peer: Peer = {
      key, socket, connected: connected.promise, apps: new Set(), pending: new Map(), inUse: 0,
      timer: setTimeout(() => retire(peer), CONNECT_TIMEOUT_MS).unref(),
    };
    peers.set(key, peer);
    socket.once('open', () => {
      clearTimeout(peer.timer);
      connected.resolve();
    });
    socket.on('error', () => retire(peer));
    socket.once('close', () => {
      connected.resolve();
      retire(peer);
    });
    socket.on('message', (data, binary) => {
      let frame: unknown;
      try {
        if (!binary) frame = JSON.parse(data.toString());
      } catch {
        retire(peer);
        return;
      }
      const parsed = responseFrame.safeParse(frame);
      if (parsed.success) peer.pending.get(parsed.data.id)?.(parsed.data);
      else if (peer.onEvent) {
        const event = connectorEventFrame.safeParse(frame);
        if (!event.success) retire(peer);
        else {
          const { type: _type, ack_id, ...input } = event.data;
          const finish = (outcome: EventHandleResult) => {
            const ok = typeof outcome === 'boolean' ? outcome : outcome.ok;
            const shouldRetire = typeof outcome === 'boolean' ? !outcome : Boolean(outcome.retire);
            if (ack_id !== undefined && peer.socket.readyState === WebSocket.OPEN) {
              try {
                peer.socket.send(JSON.stringify({ type: 'event_ack', ack_id, ok }), error => {
                  if (error || shouldRetire) retire(peer);
                });
                return;
              } catch {
                retire(peer);
                return;
              }
            }
            if (shouldRetire) retire(peer);
          };
          try {
            const result = peer.onEvent(input);
            if (result instanceof Promise) result.then(finish, () => finish({ ok: false, retire: false }));
            else finish(result);
          } catch {
            finish({ ok: false, retire: false });
          }
        }
      } else retire(peer);
    });
    return peer;
  }

  async function request({ app, url, protocol, credKey, auth, frame, signal, onEvent }: {
    app: string;
    url: URL;
    protocol: string;
    credKey: string;
    auth: Record<string, string>;
    frame: RequestFrame;
    signal: AbortSignal;
    onEvent?: Peer['onEvent'];
  }): Promise<ResponseFrame | undefined> {
    if (signal.aborted) return undefined;
    const key = peerKey(app, url, credKey, onEvent);
    const previous = apps.get(app);
    if (previous && previous.key !== key) {
      apps.delete(app);
      previous.apps.delete(app);
      if (!previous.inUse && !previous.apps.size) retire(previous);
    }
    let peer = peers.get(key);
    if (!peer) {
      try {
        peer = connect(key, url, protocol, auth);
      } catch {
        return undefined;
      }
    }
    peer.onEvent = onEvent;
    peer.apps.add(app);
    apps.set(app, peer);
    peer.inUse++;
    if (peer.socket.readyState === WebSocket.OPEN) clearTimeout(peer.timer);

    const id = randomUUID();
    const reply = Promise.withResolvers<ResponseFrame | undefined>();
    const onAbort = () => reply.resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([peer.connected, reply.promise]);
      if (signal.aborted || peer.socket.readyState !== WebSocket.OPEN) return undefined;
      const message = JSON.stringify({ type: 'http_request', id, ...frame });
      peer.pending.set(id, reply.resolve);
      try {
        // send 的回调即使报错，服务端也可能已经收到请求。
        peer.socket.send(message, error => { if (error) retire(peer); });
      } catch {
        retire(peer);
      }
      const response = await reply.promise;
      if (!response) throw new WsInterrupted();
      return response;
    } finally {
      signal.removeEventListener('abort', onAbort);
      peer.pending.delete(id);
      peer.inUse--;
      if (!peer.inUse && peers.get(key) === peer) {
        if (!peer.apps.size || peer.socket.readyState !== WebSocket.OPEN) retire(peer);
        else if (!peer.onEvent) peer.timer = setTimeout(() => retire(peer), IDLE_TIMEOUT_MS).unref();
      }
    }
  }

  function peerKey(app: string, url: URL, credKey: string, onEvent?: Peer['onEvent']) {
    return JSON.stringify([url.href, credKey, onEvent ? app : null]);
  }

  function follow(bindings: { app: string; url: URL; protocol: string; credKey: string; auth: Record<string, string>; onEvent: NonNullable<Peer['onEvent']> }[]) {
    const active = new Set<string>();
    for (const { app, url, protocol, credKey, auth, onEvent } of bindings) {
      const key = peerKey(app, url, credKey, onEvent);
      active.add(key);
      let peer = peers.get(key);
      if (!peer) {
        try {
          peer = connect(key, url, protocol, auth);
        } catch {
          onConnectFailed?.();
          continue;
        }
      }
      peer.onEvent = onEvent;
    }
    for (const peer of peers.values()) if (peer.onEvent && !active.has(peer.key)) retire(peer);
  }

  function close() {
    shutdown.abort();
    for (const peer of peers.values()) retire(peer);
  }

  return { request, follow, close, signal: shutdown.signal };
}
