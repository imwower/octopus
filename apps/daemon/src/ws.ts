// WebSocket 服务端薄封装（基于 ws）：默认文本连接仅用于向界面推送，传入 TextSocketOptions 时启用受控双向文本帧（/ws UI 共驾桥接）；
// acceptBinary 给浏览器会话的 VNC 画面转发：双向传字节，按背压暂停上游而不是断开。
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

const UNSUPPORTED_DATA = 1003;
const SESSION_ENDED = 4401;
const SHUTTING_DOWN = 1001;
const MAX_CLIENT_FRAME = 4096;
// VNC 里粘贴大段剪贴板时客户端一帧会超过 4 KiB。
const MAX_BINARY_FRAME = 64 * 1024;
// 二进制连接积压到这里就让调用方暂停上游，等 drain 再继续。
const BINARY_HIGH_WATER = 512 * 1024;
// 客户端读得太慢时断开，由它重连后按位置补齐，不在 daemon 里无限缓存。
const MAX_BUFFERED = 8 * 1024 * 1024;
// 对端不读时关闭帧发不出去；到时限直接终止，不拖住 daemon 退出。
const CLOSE_TIMEOUT_MS = 1000;

interface Connection {
  ws: WebSocket;
  socket: Duplex;
  caller: string;
  valid(): boolean;
  alive: boolean;
  binary: boolean;
  onClose?: () => void;
  closed: boolean;
}

export interface TextSocketOptions {
  maxFrame?: number;
  onMessage?: (text: string) => void;
  onClose?: () => void;
}

// sendBinary 返回 false 表示积压已到上限（或连接已关闭），调用方暂停上游，onDrain 后继续。
// onData、onDrain、onClose 各在 attach 里同步登记；onData 只保留最后一个。
export interface BinarySocket {
  sendBinary(data: Buffer): boolean;
  onData(fn: (data: Buffer) => void): void;
  onDrain(fn: () => void): void;
  onClose(fn: () => void): void;
  close(code?: number): void;
  readonly closed: boolean;
}

export function refuseUpgrade(socket: Duplex, status: number, reason: string, header = '') {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n${header}\r\n`);
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return Buffer.from(String(data));
}

export function createSockets({ pingMs = 30_000 }: { pingMs?: number } = {}) {
  const connections = new Set<Connection>();
  let timer: NodeJS.Timeout | undefined;

  function remove(connection: Connection) {
    connections.delete(connection);
    if (!connection.closed) {
      connection.closed = true;
      connection.onClose?.();
    }
    if (!connections.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function close(connection: Connection, code: number) {
    connections.delete(connection);
    const { ws } = connection;
    const deadline = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS).unref();
    ws.once('close', () => clearTimeout(deadline));
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(code);
    } else {
      ws.terminate();
    }
  }

  function sweep() {
    for (const connection of [...connections]) if (!connection.valid()) close(connection, SESSION_ENDED);
  }

  // 每个周期确认会话还有效、上一次 ping 有回应；没有回应的连接直接断开。
  function tick() {
    sweep();
    for (const connection of [...connections]) {
      if (!connection.alive) {
        connection.ws.terminate();
        continue;
      }
      connection.alive = false;
      connection.ws.ping();
    }
  }

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, maxPayload: number, binary: boolean): WebSocket | undefined {
    if (request.headers['sec-websocket-version'] !== '13') {
      refuseUpgrade(socket, 426, 'Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
      return undefined;
    }
    let accepted: WebSocket | undefined;
    const wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload,
      handleProtocols: protocols => (binary && protocols.has('binary') ? 'binary' : false),
    });
    wss.handleUpgrade(request, socket, head, ws => { accepted = ws; });
    return accepted;
  }

  function register(ws: WebSocket, socket: Duplex, identity: { caller: string; valid(): boolean }, binary: boolean, onClose?: () => void): Connection {
    const connection: Connection = { ws, socket, ...identity, alive: true, binary, onClose, closed: false };
    connections.add(connection);
    timer ??= setInterval(tick, pingMs).unref();
    ws.on('pong', () => { connection.alive = true; });
    ws.on('close', () => remove(connection));
    socket.once('finish', () => socket.destroy());
    socket.once('close', () => remove(connection));
    ws.on('error', () => ws.terminate());
    return connection;
  }

  return {
    accept(request: IncomingMessage, socket: Duplex, head: Buffer, identity: { caller: string; valid(): boolean }, options?: TextSocketOptions): ((text: string) => boolean) | undefined {
      const ws = upgrade(request, socket, head, options?.maxFrame ?? MAX_CLIENT_FRAME, false);
      if (!ws) return;
      const connection = register(ws, socket, identity, false, options?.onClose);
      if (options?.onMessage) {
        const onMessage = options.onMessage;
        ws.on('message', (data, isBinary) => {
          if (isBinary) { close(connection, UNSUPPORTED_DATA); return; }
          try {
            onMessage(toBuffer(data).toString('utf8'));
          } catch {
            // 业务消息解析异常不拖垮 WebSocket 读取循环。
          }
        });
      }
      return text => {
        if (!connections.has(connection) || ws.readyState !== WebSocket.OPEN) return false;
        if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return false; }
        ws.send(text);
        return true;
      };
    },

    acceptBinary(request: IncomingMessage, socket: Duplex, head: Buffer, identity: { caller: string; valid(): boolean }, { maxFrame = MAX_BINARY_FRAME }: { maxFrame?: number } = {}): BinarySocket | undefined {
      const ws = upgrade(request, socket, head, maxFrame, true);
      if (!ws) return;
      const connection = register(ws, socket, identity, true);
      let onDataFn: ((data: Buffer) => void) | undefined;
      const early: Buffer[] = [];
      // 客户端不发 close 帧直接半关闭时立即终止，触发 onClose 释放上游。
      socket.on('end', () => ws.terminate());
      ws.on('message', (data, isBinary) => {
        if (!isBinary) { close(connection, UNSUPPORTED_DATA); return; }
        const buf = toBuffer(data);
        if (!buf.length) return;
        if (onDataFn) onDataFn(buf);
        else early.push(buf);
      });
      return {
        sendBinary(data) {
          if (!connections.has(connection) || ws.readyState !== WebSocket.OPEN) return false;
          if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return false; }
          ws.send(data, { binary: true });
          return ws.bufferedAmount < BINARY_HIGH_WATER;
        },
        onData(fn) {
          onDataFn = fn;
          while (early.length) fn(early.shift()!);
        },
        onDrain(fn) { socket.on('drain', fn); },
        onClose(fn) {
          if (connection.closed || socket.closed) queueMicrotask(fn);
          else socket.once('close', () => fn());
        },
        close(code = 1000) { if (connections.has(connection)) close(connection, code); },
        get closed() { return !connections.has(connection); },
      };
    },

    push(text: string, visible: (caller: string) => boolean) {
      sweep();
      for (const connection of [...connections]) {
        if (connection.binary || !visible(connection.caller) || connection.ws.readyState !== WebSocket.OPEN) continue;
        if (connection.ws.bufferedAmount > MAX_BUFFERED) connection.ws.terminate();
        else connection.ws.send(text);
      }
    },

    sweep,

    closeAll() {
      for (const connection of [...connections]) close(connection, SHUTTING_DOWN);
    },
  };
}
