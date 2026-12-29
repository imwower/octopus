import { createHash, randomUUID } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const MAX_MEDIA_UPLOAD_BYTES = 20 * 1024 * 1024;
// 1 MiB 原始字节 Base64 编码后约 1.33 MiB，含 JSON 信封严格落在 daemon 2 MiB 响应上限内。
export const DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES = 1 * 1024 * 1024;
const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SESSION_ENTRIES = 5000;

export function normalizeAllowHosts(raw) {
  if (!raw) return new Set();
  const list = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw : String(raw).split(',');
  return new Set(list.map(item => String(item).trim().toLowerCase()).filter(Boolean));
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function isBlockedMetadataOrLinkLocal(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'metadata.google.internal' || h === 'metadata' || h === '0.0.0.0' || h === '::') return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h) || /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  if (/^::ffff:169\.254\.\d{1,3}\.\d{1,3}$/i.test(h) || /^::ffff:0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(h)) return true;
  return false;
}

export function hostMatchesAllowlist(parsedUrl, allowSet) {
  const host = parsedUrl.host.toLowerCase();
  const hostname = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return allowSet.has(host) || allowSet.has(hostname) || allowSet.has(`[${hostname}]`);
}

const SENSITIVE_KEY_RE = /(?:password|passwd|secret|token|authorization|cookie|credential|api_?key|access_?key|private_?key|session_?webhook)/i;
const OAPI_AUTH_ERROR_CODES = new Set([40014, 41001, 42001]);
const NEW_API_AUTH_ERROR_CODES = new Set(['InvalidAuthentication', 'InvalidAccessToken', 'TokenExpired', 'Forbidden.AccessDenied.AccessTokenInvalid']);
const VALID_MEDIA_TYPES = new Set(['image', 'voice', 'video', 'file']);

export function stripSensitive(value, depth = 0) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(item => stripSensitive(item, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    out[key] = stripSensitive(val, depth + 1);
  }
  return out;
}

export function parseBasicAuth(headers = {}) {
  const authorization = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
  const match = /^Basic\s+(\S+)$/i.exec(authorization);
  if (!match) {
    throw new HttpError(401, 'Missing or invalid Basic authorization header (client_id:client_secret)');
  }
  let decoded;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    throw new HttpError(401, 'Invalid Basic authorization encoding');
  }
  const colon = decoded.indexOf(':');
  if (colon <= 0 || colon === decoded.length - 1) {
    throw new HttpError(401, 'Basic authorization must contain non-empty client_id and client_secret');
  }
  const clientId = decoded.slice(0, colon);
  const clientSecret = decoded.slice(colon + 1);
  const credHash = createHash('sha256').update(JSON.stringify([clientId, clientSecret])).digest('hex');
  return { clientId, clientSecret, credHash };
}

export function createSessionWebhookStore({ maxTtlMs = DEFAULT_SESSION_TTL_MS, maxEntries = MAX_SESSION_ENTRIES } = {}) {
  const entries = new Map();

  function pruneExpired(now = Date.now()) {
    for (const [key, entry] of entries) {
      if (now >= entry.expiresAt) entries.delete(key);
    }
  }

  function register({ url, expiresAt, credHash, conversationId = '', conversationType = '', senderStaffId = '' }) {
    if (typeof url !== 'string' || !url.trim()) return '';
    const parsed = URL.parse(url.trim());
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return '';
    const now = Date.now();
    pruneExpired(now);
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    const maxExpiry = now + maxTtlMs;
    const requestedExpiry = typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now
      ? expiresAt
      : maxExpiry;
    const ref = `sref_${randomUUID()}`;
    entries.set(ref, {
      url: parsed.href,
      expiresAt: Math.min(requestedExpiry, maxExpiry),
      credHash,
      conversationId: String(conversationId || ''),
      conversationType: String(conversationType || ''),
      senderStaffId: String(senderStaffId || ''),
    });
    return ref;
  }

  function resolve(ref, credHash) {
    if (typeof ref !== 'string' || !ref.trim()) return { ok: false, reason: 'not_found' };
    const entry = entries.get(ref.trim());
    if (!entry || entry.credHash !== credHash) return { ok: false, reason: 'not_found' };
    if (Date.now() >= entry.expiresAt) {
      entries.delete(ref.trim());
      return { ok: false, reason: 'expired' };
    }
    return { ok: true, entry };
  }

  function countFor(credHash) {
    pruneExpired();
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.credHash === credHash) count += 1;
    }
    return count;
  }

  function clear() {
    entries.clear();
  }

  return { register, resolve, countFor, clear };
}

function toStringParamMap(cardData) {
  const out = {};
  for (const [key, value] of Object.entries(cardData ?? {})) {
    if (value === undefined || value === null) continue;
    out[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return out;
}

function buildRobotMessagePayload(params) {
  const msgType = params.msg_type || 'text';
  if (msgType === 'raw') {
    if (typeof params.msg_key !== 'string' || !params.msg_key.trim()) {
      throw new HttpError(400, 'Field msg_key is required when msg_type is raw');
    }
    const rawParam = typeof params.msg_param === 'string'
      ? params.msg_param
      : JSON.stringify(params.msg_param ?? {});
    return { msgKey: params.msg_key.trim(), msgParam: rawParam };
  }
  if (msgType === 'text' || msgType === 'sampleText') {
    if (typeof params.text !== 'string' || !params.text.trim()) {
      throw new HttpError(400, 'Field text is required for text message');
    }
    return { msgKey: 'sampleText', msgParam: JSON.stringify({ content: params.text }) };
  }
  if (msgType === 'markdown' || msgType === 'sampleMarkdown') {
    if (typeof params.text !== 'string' || !params.text.trim()) {
      throw new HttpError(400, 'Field text is required for markdown message');
    }
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : params.text.slice(0, 64);
    return { msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title, text: params.text }) };
  }
  if (msgType === 'image' || msgType === 'sampleImageMsg') {
    if (typeof params.media_id !== 'string' || !params.media_id.trim()) {
      throw new HttpError(400, 'Field media_id is required for image message');
    }
    return { msgKey: 'sampleImageMsg', msgParam: JSON.stringify({ photoURL: params.media_id.trim() }) };
  }
  if (msgType === 'file' || msgType === 'sampleFile') {
    if (typeof params.media_id !== 'string' || !params.media_id.trim()) {
      throw new HttpError(400, 'Field media_id is required for file message');
    }
    return {
      msgKey: 'sampleFile',
      msgParam: JSON.stringify({
        mediaId: params.media_id.trim(),
        fileName: typeof params.file_name === 'string' && params.file_name.trim() ? params.file_name.trim() : 'file',
        fileType: typeof params.file_type === 'string' && params.file_type.trim() ? params.file_type.trim() : 'file',
      }),
    };
  }
  throw new HttpError(400, `Unsupported msg_type: ${msgType}`);
}

function buildWebhookReplyBody(params) {
  const msgType = params.msg_type || 'text';
  const at = {};
  if (Array.isArray(params.at_user_ids) && params.at_user_ids.length) {
    at.atUserIds = params.at_user_ids.map(String);
  }
  if (params.is_at_all === true) {
    at.isAtAll = true;
  }
  const hasAt = Object.keys(at).length > 0;

  if (msgType === 'text' || msgType === 'sampleText') {
    if (typeof params.text !== 'string' || !params.text.trim()) {
      throw new HttpError(400, 'Field text is required for text reply');
    }
    return {
      msgtype: 'text',
      text: { content: params.text },
      ...(hasAt ? { at } : {}),
    };
  }
  if (msgType === 'markdown' || msgType === 'sampleMarkdown') {
    if (typeof params.text !== 'string' || !params.text.trim()) {
      throw new HttpError(400, 'Field text is required for markdown reply');
    }
    const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : params.text.slice(0, 64);
    return {
      msgtype: 'markdown',
      markdown: { title, text: params.text },
      ...(hasAt ? { at } : {}),
    };
  }
  throw new HttpError(400, 'Session webhook reply supports msg_type text or markdown');
}

function estimateBase64Bytes(b64) {
  const trimmed = b64.replace(/\s+/g, '');
  let padding = 0;
  if (trimmed.endsWith('==')) padding = 2;
  else if (trimmed.endsWith('=')) padding = 1;
  return Math.floor((trimmed.length * 3) / 4) - padding;
}

export function createDingTalkClient({
  fetchImpl = fetch,
  requestTimeoutMs = 20_000,
  maxMediaUploadBytes = MAX_MEDIA_UPLOAD_BYTES,
  maxMediaDownloadBytes = DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES,
  sessionStore = createSessionWebhookStore(),
  allowHosts = [],
} = {}) {
  const allowHostSet = normalizeAllowHosts(allowHosts);
  // In-memory OAuth2 access_token cache keyed by `${apiBaseUrl}\0${credHash}`.
  const tokenCache = new Map();
  const inFlightTokens = new Map();

  function tokenKey(options, auth) {
    return `${options.api_base_url}\0${auth.credHash}`;
  }

  function invalidateToken(options, auth, previousToken) {
    const key = tokenKey(options, auth);
    const cached = tokenCache.get(key);
    if (cached && (!previousToken || cached.token === previousToken)) {
      tokenCache.delete(key);
    }
  }

  async function fetchAccessToken(options, auth) {
    const key = tokenKey(options, auth);
    if (inFlightTokens.has(key)) return inFlightTokens.get(key);

    const promise = (async () => {
      let response;
      try {
        response = await fetchImpl(`${options.api_base_url}/v1.0/oauth2/accessToken`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ appKey: auth.clientId, appSecret: auth.clientSecret }),
          redirect: 'error',
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch {
        throw new HttpError(502, 'Failed to connect to DingTalk OAuth2 endpoint');
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); }
        catch { throw new HttpError(502, 'DingTalk OAuth2 returned invalid JSON'); }
      }
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(401, 'DingTalk OAuth2 authentication failed');
      }
      if (!response.ok) {
        const msg = parsed && typeof parsed === 'object' && (parsed.message || parsed.code)
          ? String(parsed.message || parsed.code).slice(0, 200)
          : `DingTalk OAuth2 error (${response.status})`;
        throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, msg);
      }

      const token = parsed && typeof parsed === 'object' && typeof parsed.accessToken === 'string'
        ? parsed.accessToken.trim()
        : '';
      if (!token) {
        throw new HttpError(502, 'DingTalk OAuth2 response missing accessToken');
      }
      const expireIn = Number(parsed.expireIn);
      const ttlSec = Number.isFinite(expireIn) && expireIn > 0 ? Math.max(30, expireIn - 120) : 7000;
      const entry = { token, expiresAt: Date.now() + ttlSec * 1000 };
      tokenCache.set(key, entry);
      return entry.token;
    })().finally(() => {
      inFlightTokens.delete(key);
    });

    inFlightTokens.set(key, promise);
    return promise;
  }

  async function getAccessToken(options, auth, { forceRefresh = false, previousToken = null } = {}) {
    const key = tokenKey(options, auth);
    if (forceRefresh) {
      invalidateToken(options, auth, previousToken);
    }
    const cached = tokenCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.token;
    }
    return fetchAccessToken(options, auth);
  }

  async function apiCall(options, auth, method, path, { query, body } = {}) {
    const url = new URL(`${options.api_base_url}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }

    let retried = false;
    let previousToken = null;
    for (;;) {
      const token = await getAccessToken(options, auth, { forceRefresh: retried, previousToken });
      const headers = {
        accept: 'application/json',
        'x-acs-dingtalk-access-token': token,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      };
      const init = {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
        ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(body) } : {}),
      };

      let response;
      try {
        response = await fetchImpl(url, init);
      } catch {
        throw new HttpError(502, 'Failed to connect to DingTalk API');
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); }
        catch {
          if (!response.ok) {
            throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, `DingTalk API error (${response.status})`);
          }
          throw new HttpError(502, 'DingTalk API returned invalid JSON');
        }
      }

      const errCode = parsed && typeof parsed === 'object' && typeof parsed.code === 'string' ? parsed.code : '';
      const isAuthErr = response.status === 401 || NEW_API_AUTH_ERROR_CODES.has(errCode);
      if (isAuthErr && !retried) {
        retried = true;
        previousToken = token;
        continue;
      }
      if (isAuthErr) {
        throw new HttpError(401, 'DingTalk API authentication failed');
      }
      if (!response.ok) {
        const msg = parsed && typeof parsed === 'object' && (parsed.message || parsed.code)
          ? String(parsed.message || parsed.code).slice(0, 300)
          : `DingTalk API returned HTTP ${response.status}`;
        throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, msg);
      }
      return parsed ?? {};
    }
  }

  async function oapiCall(options, auth, method, path, { query, body, formData } = {}) {
    let retried = false;
    let previousToken = null;
    for (;;) {
      const token = await getAccessToken(options, auth, { forceRefresh: retried, previousToken });
      const url = new URL(`${options.oapi_base_url}${path}`);
      url.searchParams.set('access_token', token);
      if (query) {
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
        }
      }

      const init = {
        method,
        headers: {
          accept: 'application/json',
          ...(body !== undefined && !formData ? { 'content-type': 'application/json' } : {}),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
        ...(formData ? { body: formData } : body !== undefined && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      };

      let response;
      try {
        response = await fetchImpl(url, init);
      } catch {
        throw new HttpError(502, 'Failed to connect to DingTalk OAPI');
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); }
        catch {
          if (!response.ok) {
            throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, `DingTalk OAPI error (${response.status})`);
          }
          throw new HttpError(502, 'DingTalk OAPI returned invalid JSON');
        }
      }

      const errcode = parsed && typeof parsed === 'object' && typeof parsed.errcode === 'number' ? parsed.errcode : 0;
      const isAuthErr = response.status === 401 || OAPI_AUTH_ERROR_CODES.has(errcode);
      if (isAuthErr && !retried) {
        retried = true;
        previousToken = token;
        continue;
      }
      if (isAuthErr) {
        throw new HttpError(401, 'DingTalk OAPI authentication failed');
      }
      if (!response.ok) {
        throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, `DingTalk OAPI returned HTTP ${response.status}`);
      }
      if (errcode !== 0) {
        const errmsg = typeof parsed?.errmsg === 'string' ? parsed.errmsg.slice(0, 300) : `DingTalk OAPI error ${errcode}`;
        const status = errcode === 60121 ? 404 : 422;
        throw new HttpError(status, errmsg, { errcode });
      }
      return parsed ?? {};
    }
  }

  async function status(options, auth, streamInfo) {
    await getAccessToken(options, auth);
    return {
      authenticated: true,
      robot_code: options.robot_code || '',
      corp_id: options.corp_id || '',
      stream_enabled: options.stream_enabled,
      stream: streamInfo,
      active_session_refs: sessionStore.countFor(auth.credHash),
    };
  }

  async function userGet(options, auth, userId, { language } = {}) {
    const data = await oapiCall(options, auth, 'POST', '/topapi/v2/user/get', {
      body: {
        userid: userId,
        ...(language ? { language } : {}),
      },
    });
    const clean = stripSensitive(data.result ?? data);
    return {
      user_id: String(clean.userid ?? userId),
      union_id: String(clean.unionid ?? ''),
      name: String(clean.name ?? ''),
      title: String(clean.title ?? ''),
      dept_id_list: Array.isArray(clean.dept_id_list) ? clean.dept_id_list : [],
      active: Boolean(clean.active ?? true),
      admin: Boolean(clean.admin ?? false),
      boss: Boolean(clean.boss ?? false),
      avatar: String(clean.avatar ?? ''),
    };
  }

  async function departmentUsers(options, auth, deptId, { cursor = 0, size = 50, contain_access_limit, language } = {}) {
    const data = await oapiCall(options, auth, 'POST', '/topapi/v2/user/list', {
      body: {
        dept_id: deptId,
        cursor,
        size,
        ...(contain_access_limit !== undefined ? { contain_access_limit } : {}),
        ...(language ? { language } : {}),
      },
    });
    const result = data.result && typeof data.result === 'object' ? data.result : data;
    const rawList = Array.isArray(result.list) ? result.list : [];
    const items = rawList.map(item => {
      const clean = stripSensitive(item ?? {});
      return {
        user_id: String(clean.userid ?? ''),
        union_id: String(clean.unionid ?? ''),
        name: String(clean.name ?? ''),
        title: String(clean.title ?? ''),
        dept_id_list: Array.isArray(clean.dept_id_list) ? clean.dept_id_list : [],
        active: Boolean(clean.active ?? true),
        admin: Boolean(clean.admin ?? false),
      };
    });
    return {
      dept_id: deptId,
      has_more: Boolean(result.has_more),
      next_cursor: result.next_cursor ?? null,
      items,
    };
  }

  async function docGet(options, auth, docId, { operator_id } = {}) {
    const data = await apiCall(options, auth, 'GET', `/v1.0/doc/suites/documents/${encodeURIComponent(String(docId))}`, {
      query: operator_id ? { operatorId: operator_id } : undefined,
    });
    const clean = stripSensitive(data);
    return {
      doc_id: String(clean.docId ?? clean.id ?? docId),
      title: String(clean.title ?? clean.name ?? ''),
      content: typeof clean.content === 'string' ? clean.content : (clean.content ? JSON.stringify(clean.content) : ''),
      revision: clean.revision ?? clean.version ?? null,
      updated_at: String(clean.updatedAt ?? clean.updated_at ?? ''),
    };
  }

  async function messageSend(options, auth, params) {
    const robotCode = (typeof params.robot_code === 'string' && params.robot_code.trim()) || options.robot_code;
    if (!robotCode) {
      throw new HttpError(400, 'Field robot_code is required (in request body or connector options)');
    }
    const openConversationId = typeof params.open_conversation_id === 'string' ? params.open_conversation_id.trim() : '';
    const userIds = Array.isArray(params.user_ids)
      ? params.user_ids.map(v => String(v).trim()).filter(Boolean)
      : [];

    if (!openConversationId && !userIds.length) {
      throw new HttpError(400, 'Provide open_conversation_id (group) or user_ids (DM)');
    }
    if (openConversationId && userIds.length) {
      throw new HttpError(400, 'Specify either open_conversation_id or user_ids, not both');
    }

    const { msgKey, msgParam } = buildRobotMessagePayload(params);
    if (openConversationId) {
      const data = await apiCall(options, auth, 'POST', '/v1.0/robot/groupMessages/send', {
        body: { robotCode, openConversationId, msgKey, msgParam },
      });
      return {
        target: 'group',
        open_conversation_id: openConversationId,
        process_query_key: String(data.processQueryKey ?? ''),
      };
    }

    const data = await apiCall(options, auth, 'POST', '/v1.0/robot/oToMessages/batchSend', {
      body: { robotCode, userIds, msgKey, msgParam },
    });
    return {
      target: 'dm',
      user_ids: userIds,
      process_query_key: String(data.processQueryKey ?? ''),
      invalid_staff_id_list: Array.isArray(data.invalidStaffIdList) ? data.invalidStaffIdList : [],
    };
  }

  async function messageReply(options, auth, params) {
    const hasFallbackTarget = Boolean(
      (typeof params.open_conversation_id === 'string' && params.open_conversation_id.trim())
      || (Array.isArray(params.user_ids) && params.user_ids.length > 0),
    );

    if (typeof params.session_ref === 'string' && params.session_ref.trim()) {
      const resolved = sessionStore.resolve(params.session_ref, auth.credHash);
      if (resolved.ok) {
        const webhookBody = buildWebhookReplyBody(params);
        let response;
        try {
          response = await fetchImpl(resolved.entry.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(webhookBody),
            redirect: 'error',
            signal: AbortSignal.timeout(requestTimeoutMs),
          });
        } catch {
          throw new HttpError(502, 'Failed to deliver reply to DingTalk session webhook');
        }
        const text = await response.text();
        let parsed = null;
        if (text) {
          try { parsed = JSON.parse(text); } catch { /* ignore non-JSON webhook body */ }
        }
        if (!response.ok || (parsed && typeof parsed.errcode === 'number' && parsed.errcode !== 0)) {
          const msg = parsed && typeof parsed.errmsg === 'string'
            ? parsed.errmsg.slice(0, 200)
            : `Session webhook reply failed (${response.status})`;
          throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, msg);
        }
        return {
          replied: true,
          via: 'session_webhook',
          conversation_id: resolved.entry.conversationId,
        };
      }
      if (!hasFallbackTarget) {
        if (resolved.reason === 'expired') {
          throw new HttpError(410, 'Session reference expired; provide open_conversation_id or user_ids for fallback');
        }
        throw new HttpError(404, 'Session reference not found; provide open_conversation_id or user_ids for fallback');
      }
    } else if (!hasFallbackTarget) {
      throw new HttpError(400, 'Provide session_ref or fallback target (open_conversation_id or user_ids)');
    }

    const fallback = await messageSend(options, auth, params);
    return {
      replied: true,
      via: 'fallback_send',
      ...fallback,
    };
  }

  async function messageRecall(options, auth, params) {
    const robotCode = (typeof params.robot_code === 'string' && params.robot_code.trim()) || options.robot_code;
    if (!robotCode) {
      throw new HttpError(400, 'Field robot_code is required (in request body or connector options)');
    }
    const keys = Array.isArray(params.process_query_keys)
      ? params.process_query_keys.map(v => String(v).trim()).filter(Boolean)
      : [];
    if (!keys.length) {
      throw new HttpError(400, 'Field process_query_keys must be a non-empty array');
    }

    const openConversationId = typeof params.open_conversation_id === 'string' ? params.open_conversation_id.trim() : '';
    if (openConversationId) {
      const data = await apiCall(options, auth, 'POST', '/v1.0/robot/groupMessages/recall', {
        body: { robotCode, openConversationId, processQueryKeys: keys },
      });
      return {
        target: 'group',
        success_result: Array.isArray(data.successResult) ? data.successResult : keys,
        failed_result: data.failedResult ?? {},
      };
    }

    const data = await apiCall(options, auth, 'POST', '/v1.0/robot/otoMessages/batchRecall', {
      body: { robotCode, processQueryKeys: keys },
    });
    return {
      target: 'dm',
      success_result: Array.isArray(data.successResult) ? data.successResult : keys,
      failed_result: data.failedResult ?? {},
    };
  }

  async function cardSend(options, auth, params) {
    if (typeof params.card_template_id !== 'string' || !params.card_template_id.trim()) {
      throw new HttpError(400, 'Field card_template_id is required');
    }
    if (!params.card_data || typeof params.card_data !== 'object' || Array.isArray(params.card_data)) {
      throw new HttpError(400, 'Field card_data must be a JSON object');
    }
    const robotCode = (typeof params.robot_code === 'string' && params.robot_code.trim()) || options.robot_code || '';
    const outTrackId = (typeof params.out_track_id === 'string' && params.out_track_id.trim()) || randomUUID();
    const openConversationId = typeof params.open_conversation_id === 'string' ? params.open_conversation_id.trim() : '';
    const userId = typeof params.user_id === 'string' ? params.user_id.trim() : '';
    const explicitSpaceId = typeof params.open_space_id === 'string' ? params.open_space_id.trim() : '';

    let openSpaceId = explicitSpaceId;
    let isGroup = false;
    if (!openSpaceId) {
      if (openConversationId) {
        openSpaceId = `dtv1.card//IM_GROUP.${openConversationId}`;
        isGroup = true;
      } else if (userId) {
        openSpaceId = `dtv1.card//IM_ROBOT.${userId}`;
        isGroup = false;
      } else {
        throw new HttpError(400, 'Provide open_space_id, open_conversation_id, or user_id');
      }
    } else {
      isGroup = openSpaceId.includes('IM_GROUP.');
    }

    if (!robotCode) {
      throw new HttpError(400, 'Field robot_code is required (in request body or connector options)');
    }

    const body = {
      cardTemplateId: params.card_template_id.trim(),
      outTrackId,
      callbackType: params.callback_type || 'STREAM',
      cardData: {
        cardParamMap: toStringParamMap(params.card_data),
      },
      openSpaceId,
      ...(isGroup
        ? {
          imGroupOpenSpaceModel: { supportForward: params.support_forward !== false },
          imGroupOpenDeliverModel: { robotCode },
        }
        : {
          imRobotOpenSpaceModel: { supportForward: params.support_forward !== false },
          imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode },
        }),
    };

    const data = await apiCall(options, auth, 'POST', '/v1.0/card/instances/createAndDeliver', { body });
    const clean = stripSensitive(data);
    return {
      out_track_id: outTrackId,
      open_space_id: openSpaceId,
      deliver_results: Array.isArray(clean.result?.deliverResults) ? clean.result.deliverResults : (clean.deliverResults ?? []),
    };
  }

  async function cardUpdate(options, auth, params) {
    if (typeof params.out_track_id !== 'string' || !params.out_track_id.trim()) {
      throw new HttpError(400, 'Field out_track_id is required');
    }
    if (!params.card_data || typeof params.card_data !== 'object' || Array.isArray(params.card_data)) {
      throw new HttpError(400, 'Field card_data must be a JSON object');
    }
    const body = {
      outTrackId: params.out_track_id.trim(),
      cardData: {
        cardParamMap: toStringParamMap(params.card_data),
      },
      cardUpdateOptions: {
        updateCardDataByKey: params.update_by_key !== false,
        updatePrivateDataByKey: false,
      },
    };
    await apiCall(options, auth, 'PUT', '/v1.0/card/instances', { body });
    return {
      out_track_id: params.out_track_id.trim(),
      updated: true,
    };
  }

  async function cardStream(options, auth, params) {
    if (typeof params.out_track_id !== 'string' || !params.out_track_id.trim()) {
      throw new HttpError(400, 'Field out_track_id is required');
    }
    if (typeof params.key !== 'string' || !params.key.trim()) {
      throw new HttpError(400, 'Field key is required');
    }
    if (typeof params.content !== 'string') {
      throw new HttpError(400, 'Field content must be a string');
    }
    const guid = (typeof params.guid === 'string' && params.guid.trim()) || randomUUID();
    const body = {
      outTrackId: params.out_track_id.trim(),
      guid,
      key: params.key.trim(),
      content: params.content,
      isFull: Boolean(params.is_full),
      isFinalize: Boolean(params.is_finalize),
      isError: Boolean(params.is_error),
    };
    await apiCall(options, auth, 'PUT', '/v1.0/card/streaming', { body });
    return {
      out_track_id: params.out_track_id.trim(),
      guid,
      finalized: Boolean(params.is_finalize),
      streamed: true,
    };
  }

  async function mediaUpload(options, auth, params) {
    const mediaType = typeof params.media_type === 'string' ? params.media_type.trim() : '';
    if (!VALID_MEDIA_TYPES.has(mediaType)) {
      throw new HttpError(400, 'Field media_type must be one of image, voice, video, file');
    }
    if (typeof params.filename !== 'string' || !params.filename.trim() || params.filename.length > 255) {
      throw new HttpError(400, 'Field filename must be a 1-255 character string');
    }
    if (typeof params.content_base64 !== 'string' || !params.content_base64.trim()) {
      throw new HttpError(400, 'Field content_base64 is required');
    }
    if (estimateBase64Bytes(params.content_base64) > maxMediaUploadBytes) {
      throw new HttpError(413, `Media upload exceeds ${maxMediaUploadBytes} bytes limit`);
    }
    const buf = Buffer.from(params.content_base64, 'base64');
    if (buf.byteLength > maxMediaUploadBytes) {
      throw new HttpError(413, `Media upload exceeds ${maxMediaUploadBytes} bytes limit`);
    }

    const contentType = typeof params.content_type === 'string' && params.content_type.trim()
      ? params.content_type.trim()
      : 'application/octet-stream';
    const formData = new FormData();
    formData.append('media', new Blob([buf], { type: contentType }), params.filename.trim());

    const data = await oapiCall(options, auth, 'POST', '/media/upload', {
      query: { type: mediaType },
      formData,
    });
    return {
      media_id: String(data.media_id ?? ''),
      media_type: mediaType,
      filename: params.filename.trim(),
      size_bytes: buf.byteLength,
    };
  }

  async function mediaDownload(options, auth, params) {
    if (typeof params.download_code !== 'string' || !params.download_code.trim()) {
      throw new HttpError(400, 'Field download_code is required');
    }
    const robotCode = (typeof params.robot_code === 'string' && params.robot_code.trim()) || options.robot_code;
    if (!robotCode) {
      throw new HttpError(400, 'Field robot_code is required (in request body or connector options)');
    }
    const cap = params.max_bytes !== undefined
      ? Math.min(maxMediaDownloadBytes, Math.max(1, Math.floor(params.max_bytes)))
      : maxMediaDownloadBytes;

    const meta = await apiCall(options, auth, 'POST', '/v1.0/robot/messageFiles/download', {
      body: { downloadCode: params.download_code.trim(), robotCode },
    });
    const downloadUrl = typeof meta.downloadUrl === 'string' ? meta.downloadUrl.trim() : '';
    const parsedUrl = URL.parse(downloadUrl);
    if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
      throw new HttpError(502, 'DingTalk download response missing valid downloadUrl');
    }
    if (
      isBlockedMetadataOrLinkLocal(parsedUrl.hostname)
      || (isLoopbackHostname(parsedUrl.hostname) && !hostMatchesAllowlist(parsedUrl, allowHostSet))
    ) {
      throw new HttpError(400, 'Disallowed media download host');
    }

    let response;
    try {
      response = await fetchImpl(parsedUrl.href, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      throw new HttpError(502, 'Failed to download DingTalk media file');
    }
    if (!response.ok) {
      await response.body?.cancel?.();
      throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, `Media download failed (${response.status})`);
    }

    const declaredLen = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLen) && declaredLen > cap) {
      await response.body?.cancel?.();
      throw new HttpError(413, `Downloaded media exceeds ${cap} bytes limit`, { max_bytes: cap });
    }

    const chunks = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > cap) {
          throw new HttpError(413, `Downloaded media exceeds ${cap} bytes limit`, { max_bytes: cap });
        }
        chunks.push(buf);
      }
    }
    const content = Buffer.concat(chunks);
    return {
      content_type: response.headers.get('content-type') || 'application/octet-stream',
      size_bytes: content.byteLength,
      content_base64: content.toString('base64'),
    };
  }

  async function docUpdate(options, auth, docId, params) {
    const hasTitle = typeof params.title === 'string' && params.title.trim().length > 0;
    const hasContent = typeof params.content === 'string';
    if (!hasTitle && !hasContent) {
      throw new HttpError(400, 'Provide title or content to update document');
    }
    const body = {
      ...(typeof params.operator_id === 'string' && params.operator_id.trim() ? { operatorId: params.operator_id.trim() } : {}),
      ...(hasTitle ? { title: params.title.trim() } : {}),
      ...(hasContent ? { content: params.content } : {}),
      ...(params.revision !== undefined ? { revision: params.revision } : {}),
      ...(typeof params.mode === 'string' && params.mode.trim() ? { mode: params.mode.trim() } : {}),
    };
    const data = await apiCall(options, auth, 'PATCH', `/v1.0/doc/suites/documents/${encodeURIComponent(String(docId))}`, { body });
    const clean = stripSensitive(data);
    return {
      doc_id: String(clean.docId ?? clean.id ?? docId),
      updated: true,
      title: String(clean.title ?? params.title ?? ''),
      revision: clean.revision ?? clean.version ?? params.revision ?? null,
      updated_at: String(clean.updatedAt ?? clean.updated_at ?? ''),
    };
  }

  return {
    getAccessToken,
    status,
    userGet,
    departmentUsers,
    docGet,
    messageSend,
    messageReply,
    messageRecall,
    cardSend,
    cardUpdate,
    cardStream,
    mediaUpload,
    mediaDownload,
    docUpdate,
    sessionStore,
  };
}
