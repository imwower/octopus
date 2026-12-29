import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

export const TOPIC_ROBOT = '/v1.0/im/bot/messages/get';
export const TOPIC_CARD = '/v1.0/card/instances/callback';

export const DEFAULT_STREAM_GRACE_MS = 300_000;
export const DEFAULT_MAX_BUFFER_SIZE = 500;
export const DEFAULT_CARD_OFFLINE_WAIT_MS = 1_500;
export const DEFAULT_CARD_ACK_TIMEOUT_MS = 2_200;
export const MAX_EVENT_PAYLOAD_BYTES = 8_192;

function clampStringToBytes(str, maxBytes) {
  if (typeof str !== 'string') return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

export function fitEventPayload(payload, truncatableKey = 'text') {
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v === undefined) continue;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else {
      out[k] = JSON.stringify(v);
    }
  }
  const encoded = Buffer.byteLength(JSON.stringify(out), 'utf8');
  if (encoded <= MAX_EVENT_PAYLOAD_BYTES) return out;

  if (typeof out[truncatableKey] === 'string' && out[truncatableKey].length > 0) {
    const withoutKey = { ...out, [truncatableKey]: '', truncated: true };
    const overhead = Buffer.byteLength(JSON.stringify(withoutKey), 'utf8');
    const budget = Math.max(0, MAX_EVENT_PAYLOAD_BYTES - overhead - 32);
    out[truncatableKey] = clampStringToBytes(out[truncatableKey], budget);
    out.truncated = true;
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) {
      return out;
    }
  }

  // Fallback: trim longest string fields until under 8192 bytes.
  const keysByLen = Object.keys(out)
    .filter(k => typeof out[k] === 'string')
    .sort((a, b) => out[b].length - out[a].length);
  for (const key of keysByLen) {
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= MAX_EVENT_PAYLOAD_BYTES) break;
    const without = { ...out, [key]: '', truncated: true };
    const overhead = Buffer.byteLength(JSON.stringify(without), 'utf8');
    const budget = Math.max(0, MAX_EVENT_PAYLOAD_BYTES - overhead - 32);
    out[key] = clampStringToBytes(out[key], budget);
    out.truncated = true;
  }
  return out;
}

export function extractCardActionId(cardPrivateData) {
  if (!cardPrivateData || typeof cardPrivateData !== 'object' || Array.isArray(cardPrivateData)) {
    return '';
  }
  if (Array.isArray(cardPrivateData.actionIds) && cardPrivateData.actionIds.length > 0) {
    const first = cardPrivateData.actionIds[0];
    if (typeof first === 'string' && first.trim()) return first.trim();
  }
  if (
    cardPrivateData.params
    && typeof cardPrivateData.params === 'object'
    && !Array.isArray(cardPrivateData.params)
    && typeof cardPrivateData.params.action === 'string'
    && cardPrivateData.params.action.trim()
  ) {
    return cardPrivateData.params.action.trim();
  }
  return '';
}

function parseJsonSafe(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractRobotText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.text && typeof msg.text.content === 'string') return msg.text.content;
  if (msg.content && typeof msg.content === 'object') {
    if (typeof msg.content.text === 'string') return msg.content.text;
    if (typeof msg.content.recognition === 'string') return msg.content.recognition;
    if (Array.isArray(msg.content.richText)) {
      return msg.content.richText
        .map(part => (part && typeof part.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('');
    }
  }
  return '';
}

function extractRobotDownloadCode(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (msg.content && typeof msg.content === 'object') {
    if (typeof msg.content.downloadCode === 'string') return msg.content.downloadCode;
    if (typeof msg.content.pictureDownloadCode === 'string') return msg.content.pictureDownloadCode;
    if (Array.isArray(msg.content.richText)) {
      for (const part of msg.content.richText) {
        if (part && typeof part.downloadCode === 'string' && part.downloadCode) return part.downloadCode;
      }
    }
  }
  return '';
}

export function createStreamHub({
  sessionStore,
  fetchImpl = fetch,
  WebSocketImpl = WebSocket,
  streamGraceMs = DEFAULT_STREAM_GRACE_MS,
  maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
  cardOfflineWaitMs = DEFAULT_CARD_OFFLINE_WAIT_MS,
  cardAckTimeoutMs = DEFAULT_CARD_ACK_TIMEOUT_MS,
  baseReconnectMs = 1_000,
  maxReconnectMs = 30_000,
  requestTimeoutMs = 15_000,
  logger = console,
} = {}) {
  const entries = new Map();

  function logError(message) {
    try {
      logger.error(`[dingtalk-stream] ${message}`);
    } catch {
      // ignore logger errors
    }
  }

  function credTag(credHash) {
    return String(credHash || '').slice(0, 8);
  }

  function buildStateFrame(entry, state, reason = '') {
    return {
      type: 'event',
      event_type: 'dingtalk.stream.state',
      dedupe_key: `dingtalk:stream:${state}:${Date.now()}:${randomUUID().slice(0, 8)}`,
      payload: fitEventPayload({
        state,
        reason: String(reason || ''),
        buffered_count: entry.buffer.length,
        reconnect_attempt: entry.reconnectAttempt,
        timestamp: Date.now(),
      }, 'reason'),
    };
  }

  function sendToSubscriber(entry, frame) {
    const ws = entry.subscriber;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function flushBuffer(entry) {
    while (entry.buffer.length > 0 && entry.subscriber && entry.subscriber.readyState === WebSocket.OPEN) {
      const next = entry.buffer[0];
      if (!sendToSubscriber(entry, next)) break;
      entry.buffer.shift();
    }
  }

  function resolveOfflineWaiters(entry, online) {
    const waiters = entry.offlineWaiters.splice(0, entry.offlineWaiters.length);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(online);
    }
  }

  function waitForSubscriber(entry, timeoutMs) {
    if (entry.subscriber && entry.subscriber.readyState === WebSocket.OPEN) {
      return Promise.resolve(true);
    }
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise(resolve => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = entry.offlineWaiters.indexOf(waiter);
          if (idx >= 0) entry.offlineWaiters.splice(idx, 1);
          resolve(false);
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      entry.offlineWaiters.push(waiter);
    });
  }

  function sendStreamAck(upstreamWs, messageId, { code = 200, message = 'OK', data = '{}' } = {}) {
    if (!messageId || !upstreamWs || upstreamWs.readyState !== WebSocket.OPEN) return;
    try {
      upstreamWs.send(JSON.stringify({
        code,
        headers: {
          contentType: 'application/json',
          messageId: String(messageId),
        },
        message,
        data: typeof data === 'string' ? data : JSON.stringify(data),
      }));
    } catch {
      // ignore send errors on closing upstream socket
    }
  }

  function handleRobotCallback(entry, upstreamWs, frame) {
    const messageId = frame?.headers?.messageId || '';
    const msg = parseJsonSafe(frame?.data);
    if (!msg || typeof msg !== 'object') {
      sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
      return;
    }

    let sessionRef = '';
    if (typeof msg.sessionWebhook === 'string' && msg.sessionWebhook.trim() && sessionStore) {
      sessionRef = sessionStore.register({
        url: msg.sessionWebhook,
        expiresAt: Number(msg.sessionWebhookExpiredTime) || undefined,
        credHash: entry.credHash,
        conversationId: msg.conversationId || '',
        conversationType: msg.conversationType || '',
        senderStaffId: msg.senderStaffId || msg.senderId || '',
      });
    }

    const msgId = String(msg.msgId || messageId || randomUUID());
    const text = extractRobotText(msg);
    const downloadCode = extractRobotDownloadCode(msg);
    const fileName = msg.content && typeof msg.content.fileName === 'string' ? msg.content.fileName : '';
    const dedupeKey = `dingtalk:msg:${msgId}`;
    const actorId = String(msg.senderStaffId || msg.senderId || '').trim().slice(0, 128);

    const eventFrame = {
      type: 'event',
      event_type: 'dingtalk.message.received',
      dedupe_key: dedupeKey,
      ...(actorId ? { actor_id: actorId } : {}),
      payload: fitEventPayload({
        msg_id: msgId,
        msg_type: String(msg.msgtype || 'text'),
        conversation_id: String(msg.conversationId || ''),
        conversation_type: String(msg.conversationType || ''),
        conversation_title: String(msg.conversationTitle || ''),
        sender_staff_id: String(msg.senderStaffId || ''),
        sender_id: String(msg.senderId || ''),
        sender_nick: String(msg.senderNick || ''),
        robot_code: String(msg.robotCode || entry.options.robot_code || ''),
        chatbot_user_id: String(msg.chatbotUserId || ''),
        is_in_at_list: Boolean(msg.isInAtList),
        create_at: Number(msg.createAt) || Date.now(),
        text,
        download_code: downloadCode,
        file_name: fileName,
        session_ref: sessionRef,
      }, 'text'),
    };

    if (sendToSubscriber(entry, eventFrame)) {
      sendStreamAck(upstreamWs, messageId, { code: 200, data: JSON.stringify({ response: null }) });
      return;
    }

    // Subscriber offline during grace period: buffer FIFO up to maxBufferSize.
    if (entry.buffer.length >= maxBufferSize) {
      logError(`robot event buffer full (${maxBufferSize}) for cred=${credTag(entry.credHash)}; rejecting upstream message`);
      sendStreamAck(upstreamWs, messageId, {
        code: 500,
        message: 'Subscriber offline and event buffer is full',
        data: '{}',
      });
      return;
    }

    entry.buffer.push(eventFrame);
    sendStreamAck(upstreamWs, messageId, { code: 200, data: JSON.stringify({ response: null }) });
  }

  function failPendingAcks(entry) {
    for (const [, waiter] of entry.pendingAcks) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    entry.pendingAcks.clear();
  }

  function sendAndAwaitAck(entry, eventFrame, timeoutMs) {
    const ackId = randomUUID();
    const frameWithAck = { ...eventFrame, ack_id: ackId };
    if (!sendToSubscriber(entry, frameWithAck)) return Promise.resolve(false);
    const waitMs = Math.max(50, timeoutMs);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (entry.pendingAcks.delete(ackId)) resolve(false);
      }, waitMs);
      timer.unref?.();
      entry.pendingAcks.set(ackId, { resolve, timer });
    });
  }

  function handleEventAck(credHash, frame) {
    const entry = entries.get(credHash);
    if (!entry || typeof frame?.ack_id !== 'string') return false;
    const waiter = entry.pendingAcks.get(frame.ack_id);
    if (!waiter) return false;
    entry.pendingAcks.delete(frame.ack_id);
    clearTimeout(waiter.timer);
    waiter.resolve(frame.ok === true);
    return true;
  }

  async function handleCardCallback(entry, upstreamWs, frame) {
    const messageId = frame?.headers?.messageId || '';
    const data = parseJsonSafe(frame?.data);
    if (!data || typeof data !== 'object') {
      sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
      return;
    }

    const contentObj = parseJsonSafe(data.content);
    const cardPrivateData = (contentObj && typeof contentObj === 'object' && contentObj.cardPrivateData)
      || data.cardPrivateData
      || null;
    const actionId = extractCardActionId(cardPrivateData);
    const paramsObj = cardPrivateData && typeof cardPrivateData.params === 'object' && !Array.isArray(cardPrivateData.params)
      ? cardPrivateData.params
      : {};

    const outTrackId = String(data.outTrackId || '');
    const userId = String(data.userId || '').trim();
    const actorId = userId.slice(0, 128);
    const dedupeKey = `dingtalk:card:${messageId || `${outTrackId}:${userId}:${actionId}:${Date.now()}`}`;

    const eventFrame = {
      type: 'event',
      event_type: 'dingtalk.card.action',
      dedupe_key: dedupeKey,
      ...(actorId ? { actor_id: actorId } : {}),
      payload: fitEventPayload({
        message_id: String(messageId),
        out_track_id: outTrackId,
        action_id: actionId,
        user_id: userId,
        space_id: String(data.spaceId || ''),
        space_type: String(data.spaceType || ''),
        corp_id: String(data.corpId || entry.options.corp_id || ''),
        params_json: JSON.stringify(paramsObj),
        timestamp: Date.now(),
      }, 'params_json'),
    };

    const deadline = Date.now() + cardAckTimeoutMs;
    const online = Boolean(entry.subscriber && entry.subscriber.readyState === WebSocket.OPEN);
    if (online) {
      const acked = await sendAndAwaitAck(entry, eventFrame, cardAckTimeoutMs);
      if (acked) {
        sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
        return;
      }
    } else {
      const offlineBudget = Math.min(cardOfflineWaitMs, Math.max(0, deadline - Date.now()));
      const reconnected = await waitForSubscriber(entry, offlineBudget);
      const remaining = deadline - Date.now();
      if (reconnected && remaining > 0) {
        const acked = await sendAndAwaitAck(entry, eventFrame, remaining);
        if (acked) {
          sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
          return;
        }
      }
    }

    // 未收到 daemon 落库回执：返回可重试 503，绝不先回 200 吞掉卡片点击。
    sendStreamAck(upstreamWs, messageId, {
      code: 503,
      message: 'Subscriber did not acknowledge card callback, please retry',
      data: JSON.stringify({ retry: true }),
    });
  }

  function scheduleReconnect(entry, reason = 'closed') {
    if (entry.stopped || entry.reconnectTimer) return;
    entry.state = 'reconnecting';
    entry.reconnectAttempt += 1;
    sendToSubscriber(entry, buildStateFrame(entry, 'reconnecting', reason));
    const exp = Math.min(maxReconnectMs, baseReconnectMs * (2 ** Math.min(entry.reconnectAttempt - 1, 8)));
    const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(exp * 0.25)));
    const delay = exp + jitter;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!entry.stopped) {
        void connectUpstream(entry);
      }
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  async function connectUpstream(entry) {
    if (entry.stopped || entry.connecting) return;
    entry.connecting = true;
    entry.state = 'connecting';
    try {
      const openUrl = `${entry.options.api_base_url}/v1.0/gateway/connections/open`;
      const response = await fetchImpl(openUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          clientId: entry.auth.clientId,
          clientSecret: entry.auth.clientSecret,
          subscriptions: [
            { type: 'CALLBACK', topic: TOPIC_ROBOT },
            { type: 'CALLBACK', topic: TOPIC_CARD },
          ],
          ua: 'octopus-connector-dingtalk/0.1.0',
        }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });

      const text = await response.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = null; }
      }
      if (!response.ok || !parsed || typeof parsed.endpoint !== 'string' || typeof parsed.ticket !== 'string') {
        logError(`failed to open DingTalk stream gateway (HTTP ${response.status}) for cred=${credTag(entry.credHash)}`);
        entry.connecting = false;
        scheduleReconnect(entry, `open_failed_${response.status}`);
        return;
      }

      if (entry.stopped) {
        entry.connecting = false;
        return;
      }

      const sep = parsed.endpoint.includes('?') ? '&' : '?';
      const wsUrl = `${parsed.endpoint}${sep}ticket=${encodeURIComponent(parsed.ticket)}`;
      const upstreamWs = new WebSocketImpl(wsUrl);
      entry.upstreamWs = upstreamWs;

      upstreamWs.on('open', () => {
        if (entry.stopped || entry.upstreamWs !== upstreamWs) {
          try { upstreamWs.close(); } catch { /* ignore */ }
          return;
        }
        entry.connecting = false;
        entry.reconnectAttempt = 0;
        entry.state = 'connected';
        sendToSubscriber(entry, buildStateFrame(entry, 'connected', 'upstream_open'));
      });

      upstreamWs.on('message', raw => {
        if (entry.stopped || entry.upstreamWs !== upstreamWs) return;
        const frame = parseJsonSafe(typeof raw === 'string' ? raw : raw.toString('utf8'));
        if (!frame || typeof frame !== 'object') return;
        const topic = frame.headers?.topic || '';
        const messageId = frame.headers?.messageId || '';

        if (frame.type === 'SYSTEM') {
          if (topic === 'ping') {
            sendStreamAck(upstreamWs, messageId, { code: 200, data: frame.data ?? '' });
            return;
          }
          if (topic === 'disconnect') {
            sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
            entry.upstreamWs = null;
            try { upstreamWs.close(); } catch { /* ignore */ }
            scheduleReconnect(entry, 'upstream_disconnect');
            return;
          }
          sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
          return;
        }

        if (frame.type === 'CALLBACK') {
          if (topic === TOPIC_ROBOT) {
            handleRobotCallback(entry, upstreamWs, frame);
            return;
          }
          if (topic === TOPIC_CARD) {
            void handleCardCallback(entry, upstreamWs, frame);
            return;
          }
          sendStreamAck(upstreamWs, messageId, { code: 200, data: '{}' });
        }
      });

      upstreamWs.on('error', () => {
        logError(`DingTalk stream socket error for cred=${credTag(entry.credHash)}`);
      });

      upstreamWs.on('close', () => {
        const isCurrent = entry.upstreamWs === upstreamWs;
        if (isCurrent) {
          entry.upstreamWs = null;
        }
        entry.connecting = false;
        if (!entry.stopped && isCurrent) {
          scheduleReconnect(entry, 'upstream_closed');
        }
      });
    } catch {
      logError(`error opening DingTalk stream gateway for cred=${credTag(entry.credHash)}`);
      entry.connecting = false;
      scheduleReconnect(entry, 'open_error');
    }
  }

  function teardownEntry(credHash, reason = 'stopped') {
    const entry = entries.get(credHash);
    if (!entry) return;
    entry.stopped = true;
    entries.delete(credHash);
    if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    resolveOfflineWaiters(entry, false);
    failPendingAcks(entry);
    if (entry.upstreamWs) {
      try { entry.upstreamWs.close(1000, reason); } catch { /* ignore */ }
      entry.upstreamWs = null;
    }
    entry.buffer.length = 0;
  }

  function hasActiveSubscriber(credHash) {
    const entry = entries.get(credHash);
    return Boolean(entry && entry.subscriber && entry.subscriber.readyState === WebSocket.OPEN);
  }

  function attachSubscriber(ws, options, auth) {
    const { credHash } = auth;
    const existing = entries.get(credHash);
    if (existing && existing.subscriber && existing.subscriber.readyState === WebSocket.OPEN) {
      logError(`duplicate active stream subscriber rejected for cred=${credTag(credHash)}`);
      return { ok: false, reason: 'already_active' };
    }

    let entry = existing;
    if (!entry) {
      entry = {
        credHash,
        auth,
        options,
        subscriber: ws,
        upstreamWs: null,
        connecting: false,
        stopped: false,
        state: 'connecting',
        reconnectAttempt: 0,
        reconnectTimer: null,
        graceTimer: null,
        buffer: [],
        offlineWaiters: [],
        pendingAcks: new Map(),
      };
      entries.set(credHash, entry);
      void connectUpstream(entry);
    } else {
      if (entry.graceTimer) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      }
      entry.auth = auth;
      entry.options = options;
      entry.subscriber = ws;
      resolveOfflineWaiters(entry, true);
      flushBuffer(entry);
      sendToSubscriber(entry, buildStateFrame(entry, entry.state, 'subscriber_reattached'));
      if (!entry.upstreamWs && !entry.connecting && !entry.reconnectTimer) {
        void connectUpstream(entry);
      }
    }

    return {
      ok: true,
      detach: () => {
        if (entry.subscriber !== ws) return;
        entry.subscriber = null;
        failPendingAcks(entry);
        if (entry.stopped) return;
        if (streamGraceMs <= 0) {
          teardownEntry(credHash, 'subscriber_closed');
          return;
        }
        entry.graceTimer = setTimeout(() => {
          entry.graceTimer = null;
          if (!entry.subscriber) {
            teardownEntry(credHash, 'grace_expired');
          }
        }, streamGraceMs);
        entry.graceTimer.unref?.();
      },
    };
  }

  function getStatus(credHash) {
    const entry = entries.get(credHash);
    if (!entry) {
      return {
        active: false,
        state: 'idle',
        subscriber_connected: false,
        in_grace_period: false,
        buffered_events: 0,
      };
    }
    return {
      active: true,
      state: entry.state,
      subscriber_connected: Boolean(entry.subscriber && entry.subscriber.readyState === WebSocket.OPEN),
      in_grace_period: Boolean(!entry.subscriber && entry.graceTimer),
      buffered_events: entry.buffer.length,
    };
  }

  function closeAll() {
    for (const credHash of [...entries.keys()]) {
      teardownEntry(credHash, 'server_shutdown');
    }
  }

  return {
    hasActiveSubscriber,
    attachSubscriber,
    handleEventAck,
    getStatus,
    closeAll,
  };
}
