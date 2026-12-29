import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  createDingTalkClient,
  createSessionWebhookStore,
  DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES,
  hostMatchesAllowlist,
  HttpError,
  isBlockedMetadataOrLinkLocal,
  isLoopbackHostname,
  normalizeAllowHosts,
  parseBasicAuth,
} from './client.mjs';
import {
  createStreamHub,
  DEFAULT_CARD_ACK_TIMEOUT_MS,
  DEFAULT_CARD_OFFLINE_WAIT_MS,
  DEFAULT_MAX_BUFFER_SIZE,
  DEFAULT_STREAM_GRACE_MS,
} from './stream.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 32 * 1024 * 1024;
const MAX_OPTIONS_BYTES = 8192;
const WS_PROTOCOL = 'octopus-http-ws-v1';

const DEFAULT_API_BASE_URL = 'https://api.dingtalk.com';
const DEFAULT_OAPI_BASE_URL = 'https://oapi.dingtalk.com';
const DEFAULT_ALLOWED_ORIGINS = new Set([DEFAULT_API_BASE_URL, DEFAULT_OAPI_BASE_URL]);

function constantTimeSecretEqual(supplied, expected) {
  const a = Buffer.from(String(supplied || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length || b.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function assertSafeBindHost(host, connectorSecret) {
  const normalized = String(host || '127.0.0.1').trim();
  if (!isLoopbackHostname(normalized) && !String(connectorSecret || '').trim()) {
    throw new Error('Refusing to bind DingTalk connector to non-loopback host without CONNECTOR_SECRET');
  }
}

export function openApi(baseUrl) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'dingtalk',
      version: '1.0.0',
      description: 'Standalone HTTP/WebSocket connector for DingTalk Stream events, messaging, interactive cards, media, contacts, and documents.',
    },
    ...(baseUrl ? { servers: [{ url: baseUrl }] } : {}),
    'x-octopus': {
      id: 'dingtalk',
      ws: { path: '/ws', protocol: WS_PROTOCOL },
      options_schema: {
        auth: { mode: 'required', types: ['password'] },
        fields: [
          { name: 'stream_enabled', label: '启用 Stream 长连接', type: 'boolean', default: false },
          { name: 'robot_code', label: '机器人编码', type: 'text' },
          { name: 'corp_id', label: '企业 ID', type: 'text' },
          { name: 'api_base_url', label: '新接口地址', type: 'url', default: DEFAULT_API_BASE_URL },
          { name: 'oapi_base_url', label: '旧接口地址', type: 'url', default: DEFAULT_OAPI_BASE_URL },
        ],
      },
      events: [
        {
          name: 'dingtalk.message.received',
          description: 'Emitted when the DingTalk bot receives an inbound DM or group message over Stream.',
          payload_schema: {
            type: 'object',
            properties: {
              msg_id: { type: 'string' },
              msg_type: { type: 'string' },
              conversation_id: { type: 'string' },
              conversation_type: { type: 'string' },
              conversation_title: { type: 'string' },
              sender_staff_id: { type: 'string' },
              sender_id: { type: 'string' },
              sender_nick: { type: 'string' },
              robot_code: { type: 'string' },
              chatbot_user_id: { type: 'string' },
              is_in_at_list: { type: 'boolean' },
              create_at: { type: 'integer' },
              text: { type: 'string' },
              download_code: { type: 'string' },
              file_name: { type: 'string' },
              session_ref: { type: 'string' },
              truncated: { type: 'boolean' },
            },
            required: ['msg_id', 'msg_type', 'conversation_id'],
          },
        },
        {
          name: 'dingtalk.card.action',
          description: 'Emitted when a user clicks an interactive card action over DingTalk Stream.',
          payload_schema: {
            type: 'object',
            properties: {
              message_id: { type: 'string' },
              out_track_id: { type: 'string' },
              action_id: { type: 'string' },
              user_id: { type: 'string' },
              space_id: { type: 'string' },
              space_type: { type: 'string' },
              corp_id: { type: 'string' },
              params_json: { type: 'string' },
              timestamp: { type: 'integer' },
              truncated: { type: 'boolean' },
            },
            required: ['out_track_id', 'action_id', 'user_id'],
          },
        },
        {
          name: 'dingtalk.stream.state',
          description: 'Emitted when the DingTalk Stream upstream connection changes state.',
          payload_schema: {
            type: 'object',
            properties: {
              state: { type: 'string' },
              reason: { type: 'string' },
              buffered_count: { type: 'integer' },
              reconnect_attempt: { type: 'integer' },
              timestamp: { type: 'integer' },
            },
            required: ['state', 'timestamp'],
          },
        },
      ],
    },
    paths: {
      '/status': {
        get: {
          operationId: 'status',
          summary: 'Verify DingTalk credentials and inspect connector and Stream state',
          responses: { 200: { description: 'Connector and Stream status' } },
        },
      },
      '/users/{user_id}': {
        get: {
          operationId: 'user_get',
          summary: 'Get a DingTalk user profile by staff user ID',
          parameters: [
            { name: 'user_id', in: 'path', required: true, description: 'DingTalk staff user ID', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'language', in: 'query', required: false, description: 'Locale code (e.g. zh_CN or en_US)', schema: { type: 'string', minLength: 2, maxLength: 16 } },
          ],
          responses: { 200: { description: 'Normalized user profile' } },
        },
      },
      '/departments/{dept_id}/users': {
        get: {
          operationId: 'department_users',
          summary: 'List users belonging to a DingTalk department',
          parameters: [
            { name: 'dept_id', in: 'path', required: true, description: 'DingTalk department ID', schema: { type: 'integer', minimum: 1 } },
            { name: 'cursor', in: 'query', required: false, description: 'Pagination cursor', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'size', in: 'query', required: false, description: 'Page size (1-100)', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
            { name: 'contain_access_limit', in: 'query', required: false, description: 'Include access-limited users', schema: { type: 'boolean' } },
            { name: 'language', in: 'query', required: false, description: 'Locale code', schema: { type: 'string', minLength: 2, maxLength: 16 } },
          ],
          responses: { 200: { description: 'Paginated department user list' } },
        },
      },
      '/docs/{doc_id}': {
        get: {
          operationId: 'doc_get',
          summary: 'Read a DingTalk document by ID',
          parameters: [
            { name: 'doc_id', in: 'path', required: true, description: 'DingTalk document ID', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'operator_id', in: 'query', required: false, description: 'Operator union ID', schema: { type: 'string', minLength: 1, maxLength: 128 } },
          ],
          responses: { 200: { description: 'Normalized document content' } },
        },
      },
      '/messages/send': {
        post: {
          operationId: 'message_send',
          summary: 'Send a DingTalk robot message to a group conversation or direct-message users',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    robot_code: { type: 'string', minLength: 1, maxLength: 128 },
                    open_conversation_id: { type: 'string', minLength: 1, maxLength: 256 },
                    user_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, maxItems: 20 },
                    msg_type: { type: 'string', enum: ['text', 'markdown', 'image', 'file', 'raw'], default: 'text' },
                    title: { type: 'string', maxLength: 256 },
                    text: { type: 'string', maxLength: 20000 },
                    media_id: { type: 'string', minLength: 1, maxLength: 512 },
                    file_name: { type: 'string', minLength: 1, maxLength: 255 },
                    file_type: { type: 'string', minLength: 1, maxLength: 32 },
                    msg_key: { type: 'string', minLength: 1, maxLength: 128 },
                    msg_param: { type: 'string', maxLength: 20000 },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Message dispatch result' } },
        },
      },
      '/messages/reply': {
        post: {
          operationId: 'message_reply',
          summary: 'Reply to an inbound DingTalk message using an opaque session_ref or fallback target',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    session_ref: { type: 'string', minLength: 1, maxLength: 128 },
                    robot_code: { type: 'string', minLength: 1, maxLength: 128 },
                    open_conversation_id: { type: 'string', minLength: 1, maxLength: 256 },
                    user_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, maxItems: 20 },
                    msg_type: { type: 'string', enum: ['text', 'markdown'], default: 'text' },
                    title: { type: 'string', maxLength: 256 },
                    text: { type: 'string', minLength: 1, maxLength: 20000 },
                    at_user_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, maxItems: 20 },
                    is_at_all: { type: 'boolean' },
                  },
                  required: ['text'],
                },
              },
            },
          },
          responses: { 200: { description: 'Reply delivery result' } },
        },
      },
      '/messages/recall': {
        post: {
          operationId: 'message_recall',
          summary: 'Recall previously sent DingTalk robot group or DM messages',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    robot_code: { type: 'string', minLength: 1, maxLength: 128 },
                    open_conversation_id: { type: 'string', minLength: 1, maxLength: 256 },
                    process_query_keys: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 256 }, minItems: 1, maxItems: 20 },
                  },
                  required: ['process_query_keys'],
                },
              },
            },
          },
          responses: { 200: { description: 'Recall result' } },
        },
      },
      '/cards/send': {
        post: {
          operationId: 'card_send',
          summary: 'Create and deliver a DingTalk interactive card',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    card_template_id: { type: 'string', minLength: 1, maxLength: 128 },
                    out_track_id: { type: 'string', minLength: 1, maxLength: 128 },
                    robot_code: { type: 'string', minLength: 1, maxLength: 128 },
                    open_space_id: { type: 'string', minLength: 1, maxLength: 256 },
                    open_conversation_id: { type: 'string', minLength: 1, maxLength: 256 },
                    user_id: { type: 'string', minLength: 1, maxLength: 128 },
                    callback_type: { type: 'string', enum: ['STREAM', 'HTTP'], default: 'STREAM' },
                    support_forward: { type: 'boolean', default: true },
                    card_data: { type: 'object' },
                  },
                  required: ['card_template_id', 'card_data'],
                },
              },
            },
          },
          responses: { 200: { description: 'Card delivery result' } },
        },
      },
      '/cards/update': {
        post: {
          operationId: 'card_update',
          summary: 'Update fields on an existing DingTalk interactive card',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    out_track_id: { type: 'string', minLength: 1, maxLength: 128 },
                    card_data: { type: 'object' },
                    update_by_key: { type: 'boolean', default: true },
                  },
                  required: ['out_track_id', 'card_data'],
                },
              },
            },
          },
          responses: { 200: { description: 'Card update confirmation' } },
        },
      },
      '/cards/stream': {
        post: {
          operationId: 'card_stream',
          summary: 'Stream incremental markdown or text updates to an AI card field',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    out_track_id: { type: 'string', minLength: 1, maxLength: 128 },
                    guid: { type: 'string', minLength: 1, maxLength: 128 },
                    key: { type: 'string', minLength: 1, maxLength: 128 },
                    content: { type: 'string', maxLength: 100000 },
                    is_full: { type: 'boolean', default: false },
                    is_finalize: { type: 'boolean', default: false },
                    is_error: { type: 'boolean', default: false },
                  },
                  required: ['out_track_id', 'key', 'content'],
                },
              },
            },
          },
          responses: { 200: { description: 'Card stream update confirmation' } },
        },
      },
      '/media/upload': {
        post: {
          operationId: 'media_upload',
          summary: 'Upload a base64-encoded media file to DingTalk (20 MiB max)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    media_type: { type: 'string', enum: ['image', 'voice', 'video', 'file'] },
                    filename: { type: 'string', minLength: 1, maxLength: 255 },
                    content_type: { type: 'string', minLength: 1, maxLength: 128 },
                    content_base64: { type: 'string', minLength: 1 },
                  },
                  required: ['media_type', 'filename', 'content_base64'],
                },
              },
            },
          },
          responses: { 200: { description: 'Uploaded media identifier' } },
        },
      },
      '/media/download': {
        post: {
          operationId: 'media_download',
          summary: 'Download a DingTalk robot message attachment by download_code (1 MiB max)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    download_code: { type: 'string', minLength: 1, maxLength: 512 },
                    robot_code: { type: 'string', minLength: 1, maxLength: 128 },
                    max_bytes: { type: 'integer', minimum: 1, maximum: DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES },
                  },
                  required: ['download_code'],
                },
              },
            },
          },
          responses: { 200: { description: 'Downloaded media bytes encoded as base64' } },
        },
      },
      '/docs/{doc_id}/update': {
        post: {
          operationId: 'doc_update',
          summary: 'Update a DingTalk document title or content',
          parameters: [
            { name: 'doc_id', in: 'path', required: true, description: 'DingTalk document ID', schema: { type: 'string', minLength: 1, maxLength: 128 } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    operator_id: { type: 'string', minLength: 1, maxLength: 128 },
                    title: { type: 'string', minLength: 1, maxLength: 256 },
                    content: { type: 'string', maxLength: 500000 },
                    revision: { type: 'integer', minimum: 0 },
                    mode: { type: 'string', enum: ['replace', 'append'] },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Document update result' } },
        },
      },
    },
  };
}

function normalizeUrlOption(raw, fallback, fieldName, allowHostSet) {
  const value = raw === undefined || raw === null || raw === '' ? fallback : raw;
  if (typeof value !== 'string') {
    throw new HttpError(400, `Option ${fieldName} must be a valid HTTP(S) URL`);
  }
  const parsed = URL.parse(value.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new HttpError(400, `Option ${fieldName} must be a valid HTTP(S) URL`);
  }
  if (isBlockedMetadataOrLinkLocal(parsed.hostname)) {
    throw new HttpError(400, `Option ${fieldName} points to a disallowed host`);
  }
  const allowedByDefault = DEFAULT_ALLOWED_ORIGINS.has(parsed.origin.toLowerCase());
  const allowedByOverride = allowHostSet && allowHostSet.size > 0 && hostMatchesAllowlist(parsed, allowHostSet);
  if (!allowedByDefault && !allowedByOverride) {
    throw new HttpError(400, `Option ${fieldName} host is not allowed`);
  }
  return parsed.href.replace(/\/+$/, '');
}

export function parseOptions(headers = {}, { allowHosts } = {}) {
  const allowHostSet = allowHosts instanceof Set ? allowHosts : normalizeAllowHosts(allowHosts);
  const raw = headers['x-octopus-options'];
  let obj = {};
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const str = String(raw).trim();
    if (Buffer.byteLength(str, 'utf8') > MAX_OPTIONS_BYTES) {
      throw new HttpError(400, 'X-Octopus-Options exceeds 8192 bytes limit');
    }
    let decoded;
    try {
      decoded = Buffer.from(str, 'base64url').toString('utf8');
    } catch {
      throw new HttpError(400, 'Invalid base64url X-Octopus-Options header');
    }
    if (Buffer.byteLength(decoded, 'utf8') > MAX_OPTIONS_BYTES) {
      throw new HttpError(400, 'Decoded X-Octopus-Options exceeds 8192 bytes limit');
    }
    try {
      obj = JSON.parse(decoded);
    } catch {
      throw new HttpError(400, 'Invalid JSON in X-Octopus-Options header');
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new HttpError(400, 'X-Octopus-Options must decode to a JSON object');
    }
  }

  let streamEnabled = false;
  if (obj.stream_enabled !== undefined) {
    if (typeof obj.stream_enabled === 'boolean') {
      streamEnabled = obj.stream_enabled;
    } else if (obj.stream_enabled === 'true' || obj.stream_enabled === 'false') {
      streamEnabled = obj.stream_enabled === 'true';
    } else {
      throw new HttpError(400, 'Option stream_enabled must be a boolean');
    }
  }

  const robotCode = obj.robot_code !== undefined && obj.robot_code !== null ? String(obj.robot_code).trim() : '';
  const corpId = obj.corp_id !== undefined && obj.corp_id !== null ? String(obj.corp_id).trim() : '';
  const apiBaseUrl = normalizeUrlOption(obj.api_base_url, DEFAULT_API_BASE_URL, 'api_base_url', allowHostSet);
  const oapiBaseUrl = normalizeUrlOption(obj.oapi_base_url, DEFAULT_OAPI_BASE_URL, 'oapi_base_url', allowHostSet);

  return {
    stream_enabled: streamEnabled,
    robot_code: robotCode,
    corp_id: corpId,
    api_base_url: apiBaseUrl,
    oapi_base_url: oapiBaseUrl,
  };
}

function parseOptionalInt(value, fieldName, { min, max } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isInteger(num)) {
    throw new HttpError(400, `Field ${fieldName} must be an integer`);
  }
  if (min !== undefined && num < min) {
    throw new HttpError(400, `Field ${fieldName} must be >= ${min}`);
  }
  if (max !== undefined && num > max) {
    throw new HttpError(400, `Field ${fieldName} must be <= ${max}`);
  }
  return num;
}

function parseOptionalBool(value, fieldName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new HttpError(400, `Field ${fieldName} must be a boolean`);
}

function decodePathParam(raw, name) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `Invalid URL encoding for ${name}`);
  }
  if (!decoded.trim() || decoded.length > 128 || decoded.includes('/') || decoded.includes('\\')) {
    throw new HttpError(400, `Invalid path parameter ${name}`);
  }
  return decoded.trim();
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new HttpError(413, 'Request body too large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'Request body must be a JSON object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON request body'));
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'Failed to read request body'));
    });
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function writeUpgradeError(socket, status, statusText, message) {
  const body = JSON.stringify({ error: message });
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');
  try {
    socket.end(response);
  } catch {
    socket.destroy();
  }
}

function parseWsProtocols(header) {
  if (typeof header !== 'string' || !header.trim()) return [];
  return header.split(',').map(part => part.trim()).filter(Boolean);
}

export function createDingTalkConnector({
  fetchImpl = fetch,
  WebSocketImpl,
  requestTimeoutMs = 20_000,
  streamGraceMs = DEFAULT_STREAM_GRACE_MS,
  maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
  cardOfflineWaitMs = DEFAULT_CARD_OFFLINE_WAIT_MS,
  cardAckTimeoutMs = DEFAULT_CARD_ACK_TIMEOUT_MS,
  baseReconnectMs = 1_000,
  maxReconnectMs = 30_000,
  maxMediaUploadBytes,
  maxMediaDownloadBytes,
  sessionMaxTtlMs,
  allowHosts,
  connectorSecret = '',
  logger = console,
} = {}) {
  const allowHostSet = normalizeAllowHosts(allowHosts);
  const expectedSecret = String(connectorSecret || '').trim();
  const checkCallerSecret = headers => {
    if (!expectedSecret) return;
    const supplied = typeof headers['x-connector-secret'] === 'string' ? headers['x-connector-secret'] : '';
    if (!constantTimeSecretEqual(supplied, expectedSecret)) {
      throw new HttpError(401, 'Missing or invalid X-Connector-Secret header');
    }
  };
  const sessionStore = createSessionWebhookStore(
    sessionMaxTtlMs !== undefined ? { maxTtlMs: sessionMaxTtlMs } : undefined,
  );
  const client = createDingTalkClient({
    fetchImpl,
    requestTimeoutMs,
    maxMediaUploadBytes,
    maxMediaDownloadBytes,
    sessionStore,
    allowHosts: allowHostSet,
  });
  const streamHub = createStreamHub({
    sessionStore,
    fetchImpl,
    WebSocketImpl,
    streamGraceMs,
    maxBufferSize,
    cardOfflineWaitMs,
    cardAckTimeoutMs,
    baseReconnectMs,
    maxReconnectMs,
    requestTimeoutMs,
    logger,
  });

  async function dispatch(method, pathname, query, body, options, auth) {
    const upper = String(method || 'GET').toUpperCase();

    if (upper === 'GET' && pathname === '/status') {
      return client.status(options, auth, streamHub.getStatus(auth.credHash));
    }

    let match = /^\/users\/([^/]+)$/.exec(pathname);
    if (upper === 'GET' && match) {
      const userId = decodePathParam(match[1], 'user_id');
      const language = typeof query.language === 'string' && query.language.trim() ? query.language.trim() : undefined;
      return client.userGet(options, auth, userId, { language });
    }

    match = /^\/departments\/([^/]+)\/users$/.exec(pathname);
    if (upper === 'GET' && match) {
      const deptId = parseOptionalInt(decodePathParam(match[1], 'dept_id'), 'dept_id', { min: 1 });
      const cursor = parseOptionalInt(query.cursor, 'cursor', { min: 0 }) ?? 0;
      const size = parseOptionalInt(query.size, 'size', { min: 1, max: 100 }) ?? 50;
      const containAccessLimit = parseOptionalBool(query.contain_access_limit, 'contain_access_limit');
      const language = typeof query.language === 'string' && query.language.trim() ? query.language.trim() : undefined;
      return client.departmentUsers(options, auth, deptId, {
        cursor,
        size,
        contain_access_limit: containAccessLimit,
        language,
      });
    }

    match = /^\/docs\/([^/]+)$/.exec(pathname);
    if (upper === 'GET' && match) {
      const docId = decodePathParam(match[1], 'doc_id');
      const operatorId = typeof query.operator_id === 'string' && query.operator_id.trim() ? query.operator_id.trim() : undefined;
      return client.docGet(options, auth, docId, { operator_id: operatorId });
    }

    if (upper === 'POST' && pathname === '/messages/send') {
      return client.messageSend(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/messages/reply') {
      return client.messageReply(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/messages/recall') {
      return client.messageRecall(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/cards/send') {
      return client.cardSend(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/cards/update') {
      return client.cardUpdate(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/cards/stream') {
      return client.cardStream(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/media/upload') {
      return client.mediaUpload(options, auth, body ?? {});
    }
    if (upper === 'POST' && pathname === '/media/download') {
      return client.mediaDownload(options, auth, body ?? {});
    }

    match = /^\/docs\/([^/]+)\/update$/.exec(pathname);
    if (upper === 'POST' && match) {
      const docId = decodePathParam(match[1], 'doc_id');
      return client.docUpdate(options, auth, docId, body ?? {});
    }

    throw new HttpError(404, `Unknown operation: ${upper} ${pathname}`);
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_UPLOAD_BODY_BYTES,
    handleProtocols: protocols => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'dingtalk' });
        return;
      }

      checkCallerSecret(req.headers);

      if (method === 'GET' && pathname === '/openapi.json') {
        const hostHeader = req.headers.host || '';
        const baseUrl = hostHeader ? `http://${hostHeader}` : undefined;
        sendJson(res, 200, openApi(baseUrl));
        return;
      }

      const auth = parseBasicAuth(req.headers);
      const options = parseOptions(req.headers, { allowHosts: allowHostSet });
      const query = Object.fromEntries(url.searchParams.entries());
      const bodyLimit = pathname === '/media/upload' ? MAX_UPLOAD_BODY_BYTES : MAX_BODY_BYTES;
      const body = method === 'POST' || method === 'PUT' || method === 'PATCH'
        ? await readJsonBody(req, bodyLimit)
        : undefined;

      const result = await dispatch(method, pathname, query, body, options, auth);
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, ...(err.extra || {}) });
        return;
      }
      try {
        logger.error('[dingtalk-connector] unexpected HTTP error');
      } catch {
        // ignore logger error
      }
      sendJson(res, 500, { error: 'Internal connector error' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (url.pathname !== '/ws') {
      writeUpgradeError(socket, 404, 'Not Found', 'WebSocket endpoint not found');
      return;
    }

    const offered = parseWsProtocols(req.headers['sec-websocket-protocol']);
    if (offered.length > 0 && !offered.includes(WS_PROTOCOL)) {
      writeUpgradeError(socket, 400, 'Bad Request', `Unsupported WebSocket subprotocol; expected ${WS_PROTOCOL}`);
      return;
    }

    let auth;
    let options;
    try {
      checkCallerSecret(req.headers);
      auth = parseBasicAuth(req.headers);
      options = parseOptions(req.headers, { allowHosts: allowHostSet });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      const reason = status === 401 ? 'Unauthorized' : 'Bad Request';
      writeUpgradeError(socket, status, reason, err instanceof HttpError ? err.message : 'Invalid WebSocket handshake');
      return;
    }

    if (options.stream_enabled && streamHub.hasActiveSubscriber(auth.credHash)) {
      try {
        logger.error('[dingtalk-connector] duplicate active stream_enabled WebSocket connection rejected (409)');
      } catch {
        // ignore logger error
      }
      writeUpgradeError(socket, 409, 'Conflict', 'Active stream subscriber already connected for these credentials');
      return;
    }

    wss.handleUpgrade(req, socket, head, ws => {
      let detachStream = null;
      if (options.stream_enabled) {
        const attached = streamHub.attachSubscriber(ws, options, auth);
        if (!attached.ok) {
          ws.close(4409, 'Active stream subscriber already connected');
          return;
        }
        detachStream = attached.detach;
      }

      ws.on('message', async raw => {
        let frame;
        try {
          frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
        } catch {
          return;
        }
        if (!frame || typeof frame !== 'object') return;
        if (frame.type === 'event_ack' && typeof frame.ack_id === 'string') {
          streamHub.handleEventAck(auth.credHash, frame);
          return;
        }
        if (frame.type !== 'http_request' || typeof frame.id !== 'string') return;

        try {
          const reqUrl = new URL(String(frame.path || '/'), 'http://connector.local');
          const mergedQuery = {
            ...Object.fromEntries(reqUrl.searchParams.entries()),
            ...(frame.query && typeof frame.query === 'object' ? frame.query : {}),
          };
          const result = await dispatch(
            frame.method || 'GET',
            reqUrl.pathname,
            mergedQuery,
            frame.body,
            options,
            auth,
          );
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({
              type: 'http_response',
              id: frame.id,
              status: 200,
              body: result,
            }));
          }
        } catch (err) {
          const status = err instanceof HttpError ? err.status : 500;
          const payload = err instanceof HttpError
            ? { error: err.message, ...(err.extra || {}) }
            : { error: 'Internal connector error' };
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({
              type: 'http_response',
              id: frame.id,
              status,
              body: payload,
            }));
          }
        }
      });

      ws.on('close', () => {
        detachStream?.();
      });
    });
  });

  function close() {
    streamHub.closeAll();
    sessionStore.clear();
    for (const clientWs of wss.clients) {
      try { clientWs.close(1001, 'Server shutting down'); } catch { /* ignore */ }
    }
    return new Promise(resolve => {
      server.close(() => resolve());
    });
  }

  return { server, wss, client, streamHub, sessionStore, close };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (arg === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (arg === '--allow-hosts' && argv[i + 1]) out.allowHosts = argv[++i];
    else if (arg === '--connector-secret' && argv[i + 1]) out.connectorSecret = argv[++i];
  }
  return out;
}

if (isMainModule()) {
  const cli = parseCliArgs(process.argv.slice(2));
  const host = cli.host || process.env.HOST || '127.0.0.1';
  const port = Number(cli.port || process.env.PORT || 8791);
  const allowHosts = cli.allowHosts ?? process.env.DINGTALK_ALLOW_HOSTS ?? '';
  const connectorSecret = cli.connectorSecret ?? process.env.CONNECTOR_SECRET ?? '';
  try {
    assertSafeBindHost(host, connectorSecret);
  } catch (err) {
    console.error(`[dingtalk-connector] ${err.message}`);
    process.exit(1);
  }
  const { server, close } = createDingTalkConnector({ allowHosts, connectorSecret });
  server.listen(port, host, () => {
    console.log(`DingTalk connector listening on http://${host}:${port}`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      void close().then(() => process.exit(0));
    });
  }
}
