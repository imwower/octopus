import { createHash } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const COMMIT_HEX_RE = /^[0-9a-f]{40}$/i;
const SENSITIVE_KEY_RE = /(?:private_key|pkey|password|passwd|secret|token|access_key|ssh_key|host_key|credential)/i;
const STATUS_ALIASES = {
  '0': 'pending_review',
  '1': 'approved',
  '2': 'deploying',
  '3': 'succeeded',
  '-1': 'rejected',
  '-3': 'failed',
};
const TERMINAL_STATUSES = new Set(['3', '-1', '-3']);
const OPEN_STATUSES = new Set(['0', '1', '2']);
const MAX_DEDUPE_PAGES = 10;
const DEDUPE_PAGE_SIZE = 100;
const AUTH_ERROR_RE = /(?:unauthori[sz]ed|invalid token|token expired|not logged in|登录已过期|未登录|无效令牌)/i;

const IGNORED_CUSTOM_HEADERS = new Set([
  'host', 'connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'te', 'trailer',
  'proxy-authorization', 'proxy-authenticate', 'content-length', 'content-type',
  'accept', 'accept-encoding', 'accept-language', 'user-agent', 'origin', 'referer',
  'cache-control', 'pragma', 'cookie', 'sec-websocket-key', 'sec-websocket-version',
  'sec-websocket-protocol', 'sec-websocket-extensions', 'x-connector-secret',
]);

export function validateTargetSelector({ deploy_id, app, env } = {}) {
  const normApp = typeof app === 'string' && app.trim() ? app.trim() : undefined;
  const normEnv = typeof env === 'string' && env.trim() ? env.trim() : undefined;

  let normDeployId;
  if (deploy_id !== undefined && deploy_id !== null && deploy_id !== '') {
    if (typeof deploy_id === 'number') {
      if (!Number.isSafeInteger(deploy_id) || deploy_id < 1 || deploy_id > 1_000_000_000) {
        throw new HttpError(400, 'Parameter deploy_id must be a positive integer');
      }
      normDeployId = deploy_id;
    } else if (typeof deploy_id === 'string' && /^\d+$/.test(deploy_id.trim())) {
      const parsed = Number(deploy_id.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1_000_000_000) {
        throw new HttpError(400, 'Parameter deploy_id must be a positive integer');
      }
      normDeployId = parsed;
    } else {
      throw new HttpError(400, 'Parameter deploy_id must be a positive integer');
    }
  }

  if (normDeployId !== undefined && (normApp !== undefined || normEnv !== undefined)) {
    throw new HttpError(400, 'Provide either deploy_id or app + env, not both');
  }
  if (normDeployId === undefined && (!normApp || !normEnv)) {
    throw new HttpError(400, 'Provide deploy_id or both app and env');
  }

  return { deploy_id: normDeployId, app: normApp, env: normEnv };
}

export function validateCommitSha(commit, fieldName = 'commit') {
  if (typeof commit !== 'string' || !COMMIT_HEX_RE.test(commit.trim())) {
    throw new HttpError(400, `${fieldName} must be a 40-character hexadecimal commit SHA`);
  }
  return commit.trim().toLowerCase();
}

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

export function parseAuthHeaders(headers = {}) {
  const authorization = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
  const customHeaders = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (IGNORED_CUSTOM_HEADERS.has(name) || name === 'authorization') continue;
    if (name.startsWith('x-octopus-') || name.startsWith('x-forwarded-')) continue;
    if (typeof rawValue === 'string' && rawValue.trim()) {
      customHeaders[name] = rawValue.trim();
    }
  }

  let kind = 'headers';
  let token = '';
  let username = '';
  let password = '';

  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authorization);
  const basicMatch = /^Basic\s+(\S+)$/i.exec(authorization);
  if (bearerMatch) {
    kind = 'bearer';
    token = bearerMatch[1];
  } else if (basicMatch) {
    let decoded;
    try {
      decoded = Buffer.from(basicMatch[1], 'base64').toString('utf8');
    } catch {
      throw new HttpError(401, 'Invalid Basic authorization header');
    }
    const colon = decoded.indexOf(':');
    if (colon <= 0 || colon === decoded.length - 1) {
      throw new HttpError(401, 'Invalid Basic authorization credentials');
    }
    kind = 'basic';
    username = decoded.slice(0, colon);
    password = decoded.slice(colon + 1);
  } else if (authorization) {
    kind = 'raw_auth';
    customHeaders.authorization = authorization;
  } else if (!Object.keys(customHeaders).length) {
    throw new HttpError(401, 'Missing authentication headers');
  }

  const hashInput = JSON.stringify([kind, token, username, password, Object.entries(customHeaders).sort()]);
  const credHash = createHash('sha256').update(hashInput).digest('hex');
  return { kind, token, username, password, customHeaders, credHash };
}

export function normalizeStatus(rawStatus) {
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') return '';
  return String(rawStatus).trim();
}

export function normalizeRequest(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      id: '',
      deploy_id: null,
      app_key: '',
      env_key: '',
      branch: '',
      commit: '',
      status: '',
      status_alias: 'unknown',
      terminal: false,
      success: false,
      approver_ids: [],
      reason: '',
      message: '',
    };
  }
  const clean = stripSensitive(raw);
  const status = normalizeStatus(clean.status);
  const statusAlias = typeof clean.status_alias === 'string' && clean.status_alias.trim()
    ? clean.status_alias.trim()
    : (STATUS_ALIASES[status] ?? 'unknown');

  let extraBranch = '';
  let extraCommit = '';
  if (Array.isArray(clean.extra)) {
    extraBranch = typeof clean.extra[1] === 'string' ? clean.extra[1] : '';
    extraCommit = typeof clean.extra[2] === 'string' ? clean.extra[2] : '';
  } else if (typeof clean.extra === 'string' && clean.extra.startsWith('[')) {
    try {
      const parsed = JSON.parse(clean.extra);
      if (Array.isArray(parsed)) {
        extraBranch = typeof parsed[1] === 'string' ? parsed[1] : '';
        extraCommit = typeof parsed[2] === 'string' ? parsed[2] : '';
      }
    } catch { /* ignore malformed extra */ }
  } else if (clean.extra && typeof clean.extra === 'object') {
    extraBranch = typeof clean.extra.branch === 'string' ? clean.extra.branch : '';
    extraCommit = typeof clean.extra.commit === 'string' ? clean.extra.commit : '';
  }

  const rawApprovers = clean.approver_ids ?? clean.approvers ?? [];
  const approverIds = Array.isArray(rawApprovers)
    ? rawApprovers.map(item => (item && typeof item === 'object' ? (item.id ?? item.username ?? '') : item)).filter(v => v !== '' && v !== null && v !== undefined)
    : [];

  const deployIdRaw = clean.deploy_id ?? clean.deploy?.id ?? null;
  const deployId = deployIdRaw === null || deployIdRaw === '' ? null : (Number.isFinite(Number(deployIdRaw)) ? Number(deployIdRaw) : deployIdRaw);

  const rawId = clean.id ?? clean.request_id;
  const normalized = {
    id: rawId !== undefined && rawId !== null ? String(rawId).trim() : '',
    deploy_id: deployId,
    app_key: String(clean.app_key ?? clean.app?.key ?? clean.app_name ?? ''),
    env_key: String(clean.env_key ?? clean.env?.key ?? clean.env_name ?? ''),
    branch: String(clean.branch ?? extraBranch ?? clean.version ?? ''),
    commit: String(clean.commit ?? extraCommit ?? ''),
    status,
    status_alias: statusAlias,
    terminal: TERMINAL_STATUSES.has(status),
    success: status === '3',
    approver_ids: approverIds,
    reason: String(clean.reason ?? clean.audit_reason ?? ''),
    message: String(clean.message ?? clean.name ?? clean.desc ?? ''),
  };

  if (clean.created_at) normalized.created_at = String(clean.created_at);
  if (clean.updated_at) normalized.updated_at = String(clean.updated_at);
  if (clean.created_by) normalized.created_by = String(clean.created_by);
  if (clean.reviewed_by) normalized.reviewed_by = String(clean.reviewed_by);
  return normalized;
}

function paginate(items, limit, offset) {
  const sliced = items.slice(offset, offset + limit);
  return {
    items: sliced,
    limit,
    offset,
    has_more: offset + limit < items.length,
  };
}

function toArray(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.results)) return data.results;
    if (Array.isArray(data.list)) return data.list;
  }
  return [];
}

// Returns null when the upstream response is a plain list rather than a paginated envelope.
function upstreamHasMore(data, offset, itemCount, pageSize) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!('has_more' in data || 'next' in data || 'total' in data || 'count' in data || 'page' in data)) return null;
  if (typeof data.has_more === 'boolean') return data.has_more;
  if ('next' in data) return Boolean(data.next);
  if (typeof data.total === 'number') return offset + itemCount < data.total;
  if (typeof data.count === 'number') return offset + itemCount < data.count;
  return itemCount >= pageSize;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new HttpError(499, 'Request aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HttpError(499, 'Request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createSpugClient({ fetchImpl = fetch, pollWaitMs = 3000, requestTimeoutMs = 20_000 } = {}) {
  // In-memory web-mode X-Token cache keyed by `${upstreamUrl}\0${credHash}`.
  const webSessions = new Map();
  const inFlightLogins = new Map();
  // Process-level mutexes for per-request execution and per-(upstream, target, commit) submit dedupe.
  const executeLocks = new Map();
  const submitLocks = new Map();

  async function withKeyedLock(lockMap, lockKey, fn) {
    const previous = lockMap.get(lockKey) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => current);
    lockMap.set(lockKey, tail);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (lockMap.get(lockKey) === tail) {
        lockMap.delete(lockKey);
      }
    }
  }

  function sessionKey(options, auth) {
    return `${options.upstream_url}\0${auth.credHash}`;
  }

  async function loginWeb(options, auth) {
    const key = sessionKey(options, auth);
    if (inFlightLogins.has(key)) return inFlightLogins.get(key);

    const promise = (async () => {
      const loginUrl = `${options.upstream_url}/api/account/login/`;
      let response;
      try {
        response = await fetchImpl(loginUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ username: auth.username, password: auth.password, type: 'default' }),
          redirect: 'error',
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch {
        throw new HttpError(502, 'Failed to reach Spug login endpoint');
      }
      const text = await response.text();
      let payload;
      try { payload = text ? JSON.parse(text) : {}; }
      catch { throw new HttpError(502, 'Spug login endpoint returned non-JSON response'); }

      if (response.status === 401 || response.status === 403) {
        throw new HttpError(401, 'Spug web login rejected credentials');
      }
      if (!response.ok) {
        throw new HttpError(502, `Spug web login failed with status ${response.status}`);
      }
      if (payload && typeof payload === 'object' && typeof payload.error === 'string' && payload.error.trim()) {
        throw new HttpError(401, `Spug web login failed: ${payload.error.trim().slice(0, 200)}`);
      }
      const data = payload && typeof payload === 'object' && 'data' in payload && payload.data && typeof payload.data === 'object'
        ? payload.data
        : payload;
      const token = data?.access_token ?? data?.token ?? '';
      if (typeof token !== 'string' || !token) {
        throw new HttpError(502, 'Spug web login response missing access token');
      }
      const session = {
        token,
        profile: stripSensitive({
          id: data?.id ?? null,
          username: data?.username ?? auth.username,
          nickname: data?.nickname ?? '',
          is_supper: Boolean(data?.is_supper),
        }),
      };
      webSessions.set(key, session);
      return session;
    })().finally(() => {
      inFlightLogins.delete(key);
    });

    inFlightLogins.set(key, promise);
    return promise;
  }

  async function buildUpstreamHeaders(options, auth, { forceRefresh = false, previousToken = null } = {}) {
    const headers = { accept: 'application/json' };
    if (options.api_mode === 'personal') {
      Object.assign(headers, auth.customHeaders);
      if (auth.kind === 'bearer') {
        headers.authorization = `Bearer ${auth.token}`;
      } else if (auth.kind === 'basic') {
        headers.authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
      }
      return { headers, usedWebToken: null };
    }

    // web mode
    if (auth.kind === 'basic') {
      const key = sessionKey(options, auth);
      let session = webSessions.get(key);
      if (forceRefresh && session && (!previousToken || session.token === previousToken)) {
        webSessions.delete(key);
        session = undefined;
      }
      if (!session) {
        session = await loginWeb(options, auth);
      }
      headers['x-token'] = session.token;
      return { headers, usedWebToken: session.token };
    }
    if (auth.kind === 'bearer') {
      headers['x-token'] = auth.token;
      return { headers, usedWebToken: null };
    }
    Object.assign(headers, auth.customHeaders);
    return { headers, usedWebToken: null };
  }

  async function upstreamCall(options, auth, method, path, { query, body, allow404 = false } = {}) {
    const url = new URL(`${options.upstream_url}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }

    let retried = false;
    let previousToken = null;
    for (;;) {
      const { headers, usedWebToken } = await buildUpstreamHeaders(options, auth, { forceRefresh: retried, previousToken });
      const init = {
        method,
        headers: body !== undefined ? { ...headers, 'content-type': 'application/json' } : headers,
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      };
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        init.body = JSON.stringify(body);
      }

      let response;
      try {
        response = await fetchImpl(url, init);
      } catch {
        throw new HttpError(502, 'Failed to connect to upstream Spug server');
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); }
        catch {
          if (!response.ok) {
            throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, `Upstream Spug error (${response.status})`);
          }
          throw new HttpError(502, 'Upstream Spug returned invalid JSON');
        }
      }

      const envelopeError = parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : '';
      const isUnauthorized = response.status === 401 || (Boolean(envelopeError) && AUTH_ERROR_RE.test(envelopeError));

      if (isUnauthorized && options.api_mode === 'web' && auth.kind === 'basic' && !retried) {
        retried = true;
        previousToken = usedWebToken;
        continue;
      }
      if (response.status === 401 || isUnauthorized) {
        throw new HttpError(401, envelopeError ? `Spug authentication failed: ${envelopeError.slice(0, 200)}` : 'Spug authentication failed');
      }
      if (response.status === 404 && allow404) {
        return { notFound: true, data: null };
      }
      if (!response.ok) {
        const msg = (parsed && typeof parsed === 'object' && (parsed.error || parsed.message || parsed.detail))
          ? String(parsed.error || parsed.message || parsed.detail).slice(0, 300)
          : `Upstream Spug returned HTTP ${response.status}`;
        const mappedStatus = response.status >= 400 && response.status < 500 ? response.status : 502;
        throw new HttpError(mappedStatus, msg);
      }
      if (envelopeError) {
        throw new HttpError(422, envelopeError.slice(0, 300));
      }

      const unwrapped = parsed && typeof parsed === 'object' && 'data' in parsed && ('error' in parsed || Object.keys(parsed).length <= 2)
        ? parsed.data
        : parsed;
      return { notFound: false, data: unwrapped };
    }
  }

  function prefixOf(options) {
    return options.api_prefix;
  }

  async function me(options, auth) {
    if (options.api_mode === 'personal') {
      const { data } = await upstreamCall(options, auth, 'GET', `${prefixOf(options)}/me/`);
      const clean = stripSensitive(data ?? {});
      return {
        id: clean.id ?? null,
        username: String(clean.username ?? clean.user ?? ''),
        nickname: String(clean.nickname ?? clean.name ?? ''),
        is_supper: Boolean(clean.is_supper ?? clean.is_admin ?? false),
        mode: 'personal',
        scopes: Array.isArray(clean.scopes) ? clean.scopes : [],
      };
    }
    const res = await upstreamCall(options, auth, 'GET', '/api/account/self/', { allow404: true });
    const fallback = webSessions.get(sessionKey(options, auth))?.profile ?? {};
    const clean = stripSensitive(res.notFound ? fallback : (res.data ?? fallback));
    return {
      id: clean.id ?? null,
      username: String(clean.username ?? auth.username ?? ''),
      nickname: String(clean.nickname ?? ''),
      is_supper: Boolean(clean.is_supper ?? false),
      mode: 'web',
      scopes: [],
    };
  }

  const PERSONAL_MAX_BATCH = 100;
  const PERSONAL_MAX_SCAN_PAGES = 20;

  function normalizeTarget(item) {
    const clean = stripSensitive(item ?? {});
    return {
      deploy_id: clean.deploy_id ?? clean.id ?? null,
      app_id: clean.app_id ?? clean.app?.id ?? null,
      app_key: String(clean.app_key ?? clean.app?.key ?? clean.app_name ?? ''),
      app_name: String(clean.app_name ?? clean.app?.name ?? ''),
      env_id: clean.env_id ?? clean.env?.id ?? null,
      env_key: String(clean.env_key ?? clean.env?.key ?? clean.env_name ?? ''),
      env_name: String(clean.env_name ?? clean.env?.name ?? ''),
      is_audit: Boolean(clean.is_audit),
      extend: clean.extend ?? '1',
    };
  }

  async function fetchPersonalPage(options, auth, path, baseQuery, { limit, offset }) {
    const pageSize = Math.max(1, limit);
    const normalizedOffset = Math.max(0, offset);
    if (pageSize <= PERSONAL_MAX_BATCH) {
      const { data } = await upstreamCall(options, auth, 'GET', path, {
        query: { ...baseQuery, limit: pageSize, offset: normalizedOffset },
      });
      const rawItems = toArray(data);
      const upstreamMore = upstreamHasMore(data, normalizedOffset, rawItems.length, pageSize);
      return { rawItems, upstreamMore };
    }
    const collected = [];
    let cursorOffset = normalizedOffset;
    let lastBatchMore = false;
    for (let page = 0; page < PERSONAL_MAX_SCAN_PAGES && collected.length < pageSize; page += 1) {
      const batchLimit = Math.min(PERSONAL_MAX_BATCH, pageSize - collected.length);
      const { data } = await upstreamCall(options, auth, 'GET', path, {
        query: { ...baseQuery, limit: batchLimit, offset: cursorOffset },
      });
      const rawItems = toArray(data);
      const batchMore = upstreamHasMore(data, cursorOffset, rawItems.length, batchLimit);
      if (batchMore === null) {
        return { rawItems: collected.length ? [...collected, ...rawItems] : rawItems, upstreamMore: null };
      }
      collected.push(...rawItems);
      lastBatchMore = batchMore;
      if (!batchMore || rawItems.length === 0) break;
      cursorOffset += rawItems.length;
    }
    return { rawItems: collected, upstreamMore: collected.length > pageSize ? true : lastBatchMore };
  }

  async function targetsList(options, auth, { app, env, limit = 50, offset = 0 } = {}) {
    const isPersonal = options.api_mode === 'personal';
    const path = isPersonal ? `${prefixOf(options)}/targets/` : '/api/app/deploy/';
    const pageSize = Math.max(1, limit);
    const normalizedOffset = Math.max(0, offset);
    let rawItems;
    let upstreamMore = null;
    if (isPersonal) {
      const fetched = await fetchPersonalPage(options, auth, path, { app, env }, { limit: pageSize, offset: normalizedOffset });
      rawItems = fetched.rawItems.map(normalizeTarget);
      upstreamMore = fetched.upstreamMore;
    } else {
      const { data } = await upstreamCall(options, auth, 'GET', path, { query: { app, env } });
      rawItems = toArray(data).map(normalizeTarget);
    }
    const filtered = rawItems.filter(item => {
      if (app && item.app_key !== app && item.app_name !== app) return false;
      if (env && item.env_key !== env && item.env_name !== env) return false;
      return true;
    });
    if (upstreamMore !== null) {
      return {
        items: filtered.slice(0, pageSize),
        limit,
        offset: normalizedOffset,
        has_more: upstreamMore,
      };
    }
    return paginate(filtered, pageSize, normalizedOffset);
  }

  async function targetVersions(options, auth, deployId, { kind, ref, ref_type, limit = 50, offset = 0 }) {
    const isPersonal = options.api_mode === 'personal';
    const encodedId = encodeURIComponent(String(deployId));
    const path = isPersonal
      ? `${prefixOf(options)}/targets/${encodedId}/versions/`
      : `/api/app/deploy/${encodedId}/versions/`;
    const pageSize = Math.max(1, limit);
    const normalizedOffset = Math.max(0, offset);
    let rawItems;
    let upstreamMore = null;
    if (isPersonal) {
      const fetched = await fetchPersonalPage(options, auth, path, { kind, ref, ref_type }, { limit: pageSize, offset: normalizedOffset });
      rawItems = fetched.rawItems.map(item => stripSensitive(item));
      upstreamMore = fetched.upstreamMore;
    } else {
      const { data } = await upstreamCall(options, auth, 'GET', path, { query: { kind, ref, ref_type } });
      rawItems = toArray(data).map(item => stripSensitive(item));
    }
    const page = upstreamMore !== null
      ? { items: rawItems.slice(0, pageSize), limit, offset: normalizedOffset, has_more: upstreamMore }
      : paginate(rawItems, pageSize, normalizedOffset);
    return {
      deploy_id: Number.isFinite(Number(deployId)) ? Number(deployId) : deployId,
      kind,
      ...page,
    };
  }

  async function targetApprovers(options, auth, deployId) {
    const encodedId = encodeURIComponent(String(deployId));
    const path = options.api_mode === 'personal'
      ? `${prefixOf(options)}/targets/${encodedId}/approvers/`
      : `/api/app/deploy/${encodedId}/approvers/`;
    const { data } = await upstreamCall(options, auth, 'GET', path);
    const items = toArray(data).map(item => {
      const clean = stripSensitive(item ?? {});
      return {
        id: clean.id ?? null,
        username: String(clean.username ?? ''),
        nickname: String(clean.nickname ?? clean.name ?? ''),
      };
    });
    return {
      deploy_id: Number.isFinite(Number(deployId)) ? Number(deployId) : deployId,
      items,
    };
  }

  async function resolveTarget(options, auth, rawSelector) {
    const selector = validateTargetSelector(rawSelector);
    const matches = [];
    const seenKeys = new Set();
    const inspectItems = items => {
      for (const item of items) {
        const key = item.deploy_id !== null && item.deploy_id !== undefined
          ? `id:${item.deploy_id}`
          : `ae:${item.app_key}\0${item.env_key}\0${item.app_name}\0${item.env_name}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        if (selector.deploy_id !== undefined) {
          if (String(item.deploy_id) === String(selector.deploy_id)) return item;
        } else if (
          (item.app_key === selector.app || item.app_name === selector.app)
          && (item.env_key === selector.env || item.env_name === selector.env)
        ) {
          matches.push(item);
          if (matches.length > 1) {
            throw new HttpError(409, 'Multiple Spug deploy targets matched app and env; specify deploy_id');
          }
        }
      }
      return null;
    };

    if (options.api_mode === 'personal') {
      const path = `${prefixOf(options)}/targets/`;
      let scanOffset = 0;
      for (let page = 0; page < PERSONAL_MAX_SCAN_PAGES; page += 1) {
        const { data } = await upstreamCall(options, auth, 'GET', path, {
          query: { app: selector.app, env: selector.env, limit: PERSONAL_MAX_BATCH, offset: scanOffset },
        });
        const rawItems = toArray(data);
        const found = inspectItems(rawItems.map(normalizeTarget));
        if (found) return found;
        const batchMore = upstreamHasMore(data, scanOffset, rawItems.length, PERSONAL_MAX_BATCH);
        if (!batchMore || rawItems.length === 0) break;
        scanOffset += rawItems.length;
      }
    } else {
      const { data } = await upstreamCall(options, auth, 'GET', '/api/app/deploy/', {
        query: { app: selector.app, env: selector.env },
      });
      const found = inspectItems(toArray(data).map(normalizeTarget));
      if (found) return found;
    }

    if (selector.deploy_id !== undefined || matches.length === 0) {
      throw new HttpError(404, 'Matching Spug deploy target not found');
    }
    return matches[0];
  }

  async function deployPreview(options, auth, { deploy_id, app, env, branch, commit }) {
    const selector = validateTargetSelector({ deploy_id, app, env });
    const normalizedCommit = commit ? validateCommitSha(commit, 'commit') : undefined;
    if (options.api_mode === 'personal') {
      const payload = {
        ...(selector.deploy_id !== undefined ? { deploy_id: selector.deploy_id } : {}),
        ...(selector.app ? { app: selector.app } : {}),
        ...(selector.env ? { env: selector.env } : {}),
        branch,
        ...(normalizedCommit ? { commit: normalizedCommit } : {}),
        execute: false,
      };
      const { data } = await upstreamCall(options, auth, 'POST', `${prefixOf(options)}/deploy/`, { body: payload });
      const clean = stripSensitive(data ?? {});
      return {
        deploy_id: clean.deploy_id ?? selector.deploy_id ?? null,
        app_key: String(clean.app_key ?? selector.app ?? ''),
        env_key: String(clean.env_key ?? selector.env ?? ''),
        branch: String(clean.branch ?? branch),
        commit: String(clean.commit ?? normalizedCommit ?? ''),
        is_audit: Boolean(clean.is_audit),
        approvers: Array.isArray(clean.approvers)
          ? clean.approvers.map(a => ({ id: a.id ?? null, username: String(a.username ?? ''), nickname: String(a.nickname ?? '') }))
          : [],
      };
    }

    // web mode: resolve target + optional approvers read-only
    const target = await resolveTarget(options, auth, selector);

    let resolvedCommit = normalizedCommit ?? '';
    if (!resolvedCommit) {
      const commits = await targetVersions(options, auth, target.deploy_id, { kind: 'commits', ref: branch, ref_type: 'branch', limit: 1, offset: 0 });
      const latest = commits.items[0];
      if (latest && typeof latest === 'object') {
        resolvedCommit = String(latest.id ?? latest.commit ?? latest.sha ?? '');
      }
    }
    let approvers = [];
    try {
      const res = await targetApprovers(options, auth, target.deploy_id);
      approvers = res.items;
    } catch { /* web mode may not expose per-target approvers */ }

    return {
      deploy_id: target.deploy_id,
      app_key: target.app_key,
      env_key: target.env_key,
      branch,
      commit: resolvedCommit,
      is_audit: Boolean(target.is_audit),
      approvers,
    };
  }

  async function requestsList(options, auth, { app, env, status, mine, limit = 50, offset = 0 } = {}) {
    const isPersonal = options.api_mode === 'personal';
    const path = isPersonal ? `${prefixOf(options)}/requests/` : '/api/deploy/request/';
    const pageSize = Math.max(1, limit);
    const normalizedOffset = Math.max(0, offset);
    const hasStatusFilter = status !== undefined && status !== null && status !== '';

    // Personal API accepts only limit/offset (limit 1-100) and rejects status/page/page_size.
    if (isPersonal && hasStatusFilter) {
      const targetStatus = String(status);
      const matched = [];
      const seenIds = new Set();
      const needed = normalizedOffset + pageSize + 1;
      let scanOffset = 0;
      let lastBatchMore = false;
      let hitScanCap = false;
      for (let page = 0; page < PERSONAL_MAX_SCAN_PAGES; page += 1) {
        const { data } = await upstreamCall(options, auth, 'GET', path, {
          query: {
            app,
            env,
            mine: mine ? '1' : undefined,
            limit: PERSONAL_MAX_BATCH,
            offset: scanOffset,
          },
        });
        const rawItems = toArray(data);
        for (const raw of rawItems) {
          const item = normalizeRequest(raw);
          if (item.id !== null && item.id !== undefined) {
            if (seenIds.has(item.id)) continue;
            seenIds.add(item.id);
          }
          if (app && item.app_key !== app) continue;
          if (env && item.env_key !== env) continue;
          if (item.status !== targetStatus) continue;
          matched.push(item);
        }
        const batchMore = upstreamHasMore(data, scanOffset, rawItems.length, PERSONAL_MAX_BATCH);
        lastBatchMore = batchMore === true;
        if (matched.length >= needed || !batchMore || rawItems.length === 0) break;
        scanOffset += rawItems.length;
        if (page === PERSONAL_MAX_SCAN_PAGES - 1) hitScanCap = true;
      }
      return {
        items: matched.slice(normalizedOffset, normalizedOffset + pageSize),
        limit,
        offset: normalizedOffset,
        has_more: matched.length > normalizedOffset + pageSize || (hitScanCap && lastBatchMore),
      };
    }

    if (isPersonal) {
      const fetched = await fetchPersonalPage(
        options,
        auth,
        path,
        { app, env, mine: mine ? '1' : undefined },
        { limit: pageSize, offset: normalizedOffset },
      );
      const normalized = fetched.rawItems.map(normalizeRequest).filter(item => {
        if (app && item.app_key !== app) return false;
        if (env && item.env_key !== env) return false;
        return true;
      });
      if (fetched.upstreamMore !== null) {
        return {
          items: normalized.slice(0, pageSize),
          limit,
          offset: normalizedOffset,
          has_more: fetched.upstreamMore,
        };
      }
      return paginate(normalized, pageSize, normalizedOffset);
    }

    const query = {
      app,
      env,
      status: status !== undefined && status !== null ? String(status) : undefined,
      mine: mine !== undefined ? String(Boolean(mine)) : undefined,
      limit: pageSize,
      offset: normalizedOffset,
      page: Math.floor(normalizedOffset / pageSize) + 1,
      page_size: pageSize,
    };
    const { data } = await upstreamCall(options, auth, 'GET', path, { query });
    const rawItems = toArray(data);
    const normalized = rawItems.map(normalizeRequest).filter(item => {
      if (app && item.app_key !== app) return false;
      if (env && item.env_key !== env) return false;
      if (hasStatusFilter && item.status !== String(status)) return false;
      return true;
    });
    const upstreamMore = upstreamHasMore(data, normalizedOffset, rawItems.length, pageSize);
    if (upstreamMore !== null) {
      return {
        items: normalized.slice(0, pageSize),
        limit,
        offset: normalizedOffset,
        has_more: upstreamMore,
      };
    }
    return paginate(normalized, pageSize, normalizedOffset);
  }

  async function requestGet(options, auth, requestId) {
    const encodedId = encodeURIComponent(String(requestId));
    const path = options.api_mode === 'personal'
      ? `${prefixOf(options)}/requests/${encodedId}/`
      : `/api/deploy/request/${encodedId}/`;
    const res = await upstreamCall(options, auth, 'GET', path, { allow404: true });
    if (res.notFound) throw new HttpError(404, `Spug request ${requestId} not found`);
    return normalizeRequest(res.data);
  }

  async function deploySubmit(options, auth, { deploy_id, app, env, branch, commit, message, approver_ids, dedupe_open = true }) {
    const selector = validateTargetSelector({ deploy_id, app, env });
    const normalizedCommit = validateCommitSha(commit, 'commit');
    const target = await resolveTarget(options, auth, selector);
    const targetKey = target.deploy_id !== null && target.deploy_id !== undefined
      ? `deploy:${target.deploy_id}`
      : `app:${target.app_key}\0env:${target.env_key}`;
    const lockKey = `${options.upstream_url}\0${targetKey}\0${normalizedCommit}`;

    return withKeyedLock(submitLocks, lockKey, async () => {
      if (dedupe_open) {
        const seenIds = new Set();
        for (let pageIdx = 0; pageIdx < MAX_DEDUPE_PAGES; pageIdx += 1) {
          const existing = await requestsList(options, auth, {
            app: target.app_key || selector.app,
            env: target.env_key || selector.env,
            limit: DEDUPE_PAGE_SIZE,
            offset: pageIdx * DEDUPE_PAGE_SIZE,
          });
          const matched = existing.items.find(req => {
            if (!OPEN_STATUSES.has(req.status)) return false;
            if (req.commit.toLowerCase() !== normalizedCommit) return false;
            if (req.deploy_id !== null && target.deploy_id !== null) {
              return String(req.deploy_id) === String(target.deploy_id);
            }
            return Boolean(target.app_key && target.env_key && req.app_key === target.app_key && req.env_key === target.env_key);
          });
          if (matched) {
            return { status: 200, body: { deduplicated: true, request: matched } };
          }
          let sawNew = false;
          for (const req of existing.items) {
            if (req.id && !seenIds.has(req.id)) {
              seenIds.add(req.id);
              sawNew = true;
            }
          }
          if (!existing.has_more || existing.items.length === 0 || !sawNew) break;
        }
      }

      if (options.api_mode === 'personal') {
        const payload = {
          ...(selector.deploy_id !== undefined ? { deploy_id: selector.deploy_id } : {}),
          ...(selector.app ? { app: selector.app } : {}),
          ...(selector.env ? { env: selector.env } : {}),
          branch,
          commit: normalizedCommit,
          ...(message ? { message } : {}),
          ...(Array.isArray(approver_ids) ? { approver_ids } : {}),
          execute: true,
        };
        const { data } = await upstreamCall(options, auth, 'POST', `${prefixOf(options)}/deploy/`, { body: payload });
        const created = normalizeRequest(data?.request ?? data);
        if (!created.id) {
          throw new HttpError(502, 'Spug deploy submit response missing request id');
        }
        return { status: 201, body: { deduplicated: false, request: created } };
      }

      // web mode
      const payload = {
        deploy_id: target.deploy_id,
        name: message || `${branch}@${normalizedCommit.slice(0, 8)}`,
        type: '1',
        extra: JSON.stringify(['branch', branch, normalizedCommit]),
        ...(Array.isArray(approver_ids) ? { approver_ids } : {}),
      };
      const { data } = await upstreamCall(options, auth, 'POST', '/api/deploy/request/', { body: payload });
      const created = normalizeRequest(data?.request ?? data);
      if (!created.id) {
        throw new HttpError(502, 'Spug deploy submit response missing request id');
      }
      return { status: 201, body: { deduplicated: false, request: created } };
    });
  }

  async function requestReview(options, auth, requestId, { decision, reason, expected_commit, actor_external_id, callback_id }) {
    const current = await requestGet(options, auth, requestId);
    if (expected_commit !== undefined) {
      const expected = validateCommitSha(expected_commit, 'expected_commit');
      if (current.commit.toLowerCase() !== expected) {
        throw new HttpError(409, 'Request commit does not match expected_commit', {
          expected_commit: expected,
          actual_commit: current.commit,
          request: current,
        });
      }
    }

    const targetStatus = decision === 'approve' ? '1' : '-1';
    if (current.status === targetStatus) {
      return { idempotent: true, request: current };
    }
    if (current.status !== '0') {
      throw new HttpError(409, `Request is not pending review (current status: ${current.status})`, {
        current_status: current.status,
        request: current,
      });
    }

    const encodedId = encodeURIComponent(String(requestId));
    const isPass = decision === 'approve';
    let reviewMethod;
    let reviewPath;
    let reviewBody;

    if (options.review_path) {
      reviewPath = options.review_path.replaceAll('{request_id}', encodedId);
      reviewMethod = options.api_mode === 'web' && !options.review_path.includes('{request_id}') ? 'PATCH' : 'POST';
      reviewBody = {
        id: Number.isFinite(Number(requestId)) ? Number(requestId) : requestId,
        decision,
        is_pass: isPass,
        ...(reason !== undefined ? { reason } : {}),
        ...(actor_external_id !== undefined ? { actor_external_id } : {}),
        ...(callback_id !== undefined ? { callback_id } : {}),
      };
    } else if (options.api_mode === 'web') {
      reviewMethod = 'PATCH';
      reviewPath = '/api/deploy/request/';
      reviewBody = {
        id: Number.isFinite(Number(requestId)) ? Number(requestId) : requestId,
        is_pass: isPass,
        reason: reason ?? '',
      };
    } else {
      reviewMethod = 'POST';
      reviewPath = `${prefixOf(options)}/requests/${encodedId}/review/`;
      reviewBody = {
        decision,
        is_pass: isPass,
        ...(reason !== undefined ? { reason } : {}),
        ...(actor_external_id !== undefined ? { actor_external_id } : {}),
        ...(callback_id !== undefined ? { callback_id } : {}),
      };
    }

    const { data } = await upstreamCall(options, auth, reviewMethod, reviewPath, { body: reviewBody });
    const updated = data && typeof data === 'object' && ('status' in data || 'id' in data || 'request_id' in data)
      ? normalizeRequest(data)
      : await requestGet(options, auth, requestId);
    return { idempotent: false, request: updated };
  }

  async function requestExecute(options, auth, requestId, { expected_commit, wait = false, timeout_sec } = {}, signal) {
    const expected = expected_commit !== undefined ? validateCommitSha(expected_commit, 'expected_commit') : undefined;
    const clampedTimeoutSec = timeout_sec === undefined ? 120 : Math.min(270, Math.max(1, Math.floor(timeout_sec)));

    async function waitForTerminal(initial) {
      let latest = initial;
      const deadline = Date.now() + clampedTimeoutSec * 1000;
      while (!latest.terminal && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(pollWaitMs, remaining), signal);
        latest = await requestGet(options, auth, requestId);
      }
      return latest;
    }

    const lockKey = `${options.upstream_url}\0${String(requestId)}`;
    const dispatchResult = await withKeyedLock(executeLocks, lockKey, async () => {
      const current = await requestGet(options, auth, requestId);
      if (expected !== undefined && current.commit.toLowerCase() !== expected) {
        throw new HttpError(409, 'Request commit does not match expected_commit', {
          expected_commit: expected,
          actual_commit: current.commit,
          request: current,
        });
      }

      if (current.status === '2' || current.status === '3') {
        return { alreadyDispatched: true, latest: current };
      }
      if (current.status !== '1') {
        throw new HttpError(409, `Request must be approved (status=1) before execution (current status: ${current.status})`, {
          current_status: current.status,
          request: current,
        });
      }

      const encodedId = encodeURIComponent(String(requestId));
      const execPath = options.api_mode === 'personal'
        ? `${prefixOf(options)}/requests/${encodedId}/execute/`
        : `/api/deploy/request/${encodedId}/`;
      const { data } = await upstreamCall(options, auth, 'POST', execPath, { body: {} });

      const latest = data && typeof data === 'object' && ('status' in data || 'id' in data || 'request_id' in data)
        ? normalizeRequest(data)
        : await requestGet(options, auth, requestId);
      return { alreadyDispatched: false, latest };
    });

    let latest = dispatchResult.latest;
    if (wait && !latest.terminal) {
      latest = await waitForTerminal(latest);
    }
    return { already_dispatched: dispatchResult.alreadyDispatched, timed_out: wait ? !latest.terminal : false, request: latest };
  }

  return {
    me,
    targetsList,
    targetVersions,
    targetApprovers,
    deployPreview,
    requestsList,
    requestGet,
    deploySubmit,
    requestReview,
    requestExecute,
  };
}
