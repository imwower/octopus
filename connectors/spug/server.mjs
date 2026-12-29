import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createSpugClient, HttpError, parseAuthHeaders, validateTargetSelector } from './client.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_OPTIONS_BYTES = 8192;
const MAX_EVENT_PAYLOAD_BYTES = 8192;
const DEFAULT_POLL_CHECKPOINT_TTL_MS = 30 * 60 * 1000;
const MAX_POLL_CHECKPOINTS = 128;
const WS_PROTOCOL = 'octopus-http-ws-v1';
const API_MODES = new Set(['personal', 'web']);
const VERSION_KINDS = new Set(['branches', 'tags', 'commits']);

function constantTimeSecretEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normalizeAllowHosts(allowHosts) {
  const list = Array.isArray(allowHosts)
    ? allowHosts
    : (typeof allowHosts === 'string' ? allowHosts.split(',') : []);
  const set = new Set();
  for (const raw of list) {
    const item = String(raw ?? '').trim().toLowerCase();
    if (item) set.add(item);
  }
  return set;
}

function isLoopbackHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
}

function isBlockedMetadataOrLinkLocal(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === '0.0.0.0' || host === '::' || host === 'metadata.google.internal' || host === 'metadata.goog') return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.startsWith('fe80:') || host.startsWith('fd00:ec2::254')) return true;
  if (host.startsWith('::ffff:')) {
    const v4 = host.slice('::ffff:'.length);
    if (/^169\.254\./.test(v4) || /^0\./.test(v4)) return true;
  }
  return false;
}

function hostMatchesAllowlist(parsedUrl, allowHostSet) {
  if (!allowHostSet || allowHostSet.size === 0) return false;
  const hostname = parsedUrl.hostname.toLowerCase();
  const host = parsedUrl.host.toLowerCase();
  return allowHostSet.has(hostname) || allowHostSet.has(host) || allowHostSet.has(parsedUrl.origin.toLowerCase());
}

export function assertSafeBindHost(host, connectorSecret) {
  if (!isLoopbackHostname(host) && !String(connectorSecret ?? '').trim()) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without CONNECTOR_SECRET (--connector-secret)`);
  }
}

function buildEventPayloadSchema() {
  return {
    type: 'object',
    properties: {
      request_id: { type: 'string' },
      deploy_id: { type: 'integer' },
      app_key: { type: 'string' },
      env_key: { type: 'string' },
      branch: { type: 'string' },
      commit: { type: 'string' },
      status: { type: 'string' },
      status_alias: { type: 'string' },
      terminal: { type: 'boolean' },
      success: { type: 'boolean' },
      reason: { type: 'string' },
      actor_id: { type: 'string' },
    },
    required: ['request_id', 'status'],
  };
}

export function openApi(baseUrl) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'spug',
      version: '1.0.0',
      description: 'Standalone HTTP/WebSocket connector for Spug deployment targets, requests, reviews, and execution.',
    },
    ...(baseUrl ? { servers: [{ url: baseUrl }] } : {}),
    'x-octopus': {
      id: 'spug',
      ws: { path: '/ws', protocol: WS_PROTOCOL },
      options_schema: {
        auth: { mode: 'required', types: ['token', 'password', 'headers'] },
        fields: [
          { name: 'upstream_url', label: 'Spug 服务地址', type: 'url', required: true },
          { name: 'api_mode', label: '接口模式', type: 'select', default: 'personal', options: ['personal', 'web'] },
          { name: 'api_prefix', label: '个人接口前缀', type: 'text', default: '/api/apis/personal' },
          { name: 'review_path', label: '自定义审核路径', type: 'text' },
          { name: 'poll_interval_sec', label: '事件轮询间隔（秒）', type: 'number', min: 0, max: 300, default: 0 },
        ],
      },
      events: [
        {
          name: 'spug.request.created',
          description: 'Emitted when a new Spug deployment request is detected.',
          payload_schema: buildEventPayloadSchema(),
        },
        {
          name: 'spug.request.reviewed',
          description: 'Emitted when a pending Spug deployment request is approved or rejected.',
          payload_schema: buildEventPayloadSchema(),
        },
        {
          name: 'spug.deploy.finished',
          description: 'Emitted when a Spug deployment reaches a terminal completion or failure state.',
          payload_schema: buildEventPayloadSchema(),
        },
      ],
    },
    paths: {
      '/me': {
        get: {
          operationId: 'me',
          summary: 'Verify Spug credentials and inspect current account identity',
          responses: { 200: { description: 'Authenticated identity' } },
        },
      },
      '/targets': {
        get: {
          operationId: 'targets_list',
          summary: 'List Spug deployment targets',
          parameters: [
            { name: 'app', in: 'query', required: false, description: 'Filter by application key or name', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'env', in: 'query', required: false, description: 'Filter by environment key or name', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'limit', in: 'query', required: false, description: 'Maximum items to return (1-200)', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'offset', in: 'query', required: false, description: 'Pagination offset', schema: { type: 'integer', minimum: 0, default: 0 } },
          ],
          responses: { 200: { description: 'Normalized target list' } },
        },
      },
      '/targets/{deploy_id}/versions': {
        get: {
          operationId: 'target_versions',
          summary: 'List branches, tags, or commits for a deployment target',
          parameters: [
            { name: 'deploy_id', in: 'path', required: true, description: 'Spug deploy target ID', schema: { type: 'string', minLength: 1, maxLength: 64 } },
            { name: 'kind', in: 'query', required: true, description: 'Version listing kind', schema: { type: 'string', enum: ['branches', 'tags', 'commits'] } },
            { name: 'ref', in: 'query', required: false, description: 'Branch or tag reference name', schema: { type: 'string', minLength: 1, maxLength: 256 } },
            { name: 'ref_type', in: 'query', required: false, description: 'Reference type (branch or tag)', schema: { type: 'string', minLength: 1, maxLength: 32 } },
            { name: 'limit', in: 'query', required: false, description: 'Maximum items to return (1-200)', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'offset', in: 'query', required: false, description: 'Pagination offset', schema: { type: 'integer', minimum: 0, default: 0 } },
          ],
          responses: { 200: { description: 'Normalized version list' } },
        },
      },
      '/targets/{deploy_id}/approvers': {
        get: {
          operationId: 'target_approvers',
          summary: 'List approvers configured for a deployment target',
          parameters: [
            { name: 'deploy_id', in: 'path', required: true, description: 'Spug deploy target ID', schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          responses: { 200: { description: 'Approver list' } },
        },
      },
      '/deploy/preview': {
        get: {
          operationId: 'deploy_preview',
          summary: 'Read-only deployment preflight preview',
          parameters: [
            { name: 'deploy_id', in: 'query', required: false, description: 'Spug deploy target ID', schema: { type: 'integer', minimum: 1 } },
            { name: 'app', in: 'query', required: false, description: 'Application key or name', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'env', in: 'query', required: false, description: 'Environment key or name', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'branch', in: 'query', required: true, description: 'Git branch name', schema: { type: 'string', minLength: 1, maxLength: 256 } },
            { name: 'commit', in: 'query', required: false, description: 'Full 40-character hexadecimal commit SHA', schema: { type: 'string', minLength: 40, maxLength: 40 } },
          ],
          responses: { 200: { description: 'Normalized deployment preview' } },
        },
      },
      '/requests': {
        get: {
          operationId: 'requests_list',
          summary: 'List Spug deployment requests',
          parameters: [
            { name: 'app', in: 'query', required: false, description: 'Filter by application key', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'env', in: 'query', required: false, description: 'Filter by environment key', schema: { type: 'string', minLength: 1, maxLength: 128 } },
            { name: 'status', in: 'query', required: false, description: 'Filter by status code (0, 1, 2, 3, -1, -3)', schema: { type: 'string', minLength: 1, maxLength: 16 } },
            { name: 'mine', in: 'query', required: false, description: 'Only return requests created by current user', schema: { type: 'boolean' } },
            { name: 'limit', in: 'query', required: false, description: 'Maximum items to return (1-200)', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
            { name: 'offset', in: 'query', required: false, description: 'Pagination offset', schema: { type: 'integer', minimum: 0, default: 0 } },
          ],
          responses: { 200: { description: 'Normalized request list' } },
        },
      },
      '/requests/{request_id}': {
        get: {
          operationId: 'request_get',
          summary: 'Get a single Spug deployment request by ID',
          parameters: [
            { name: 'request_id', in: 'path', required: true, description: 'Spug deployment request ID', schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          responses: { 200: { description: 'Normalized request details' } },
        },
      },
      '/deploy/submit': {
        post: {
          operationId: 'deploy_submit',
          summary: 'Submit a Spug deployment request with full 40-char commit SHA',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    deploy_id: { type: 'integer', minimum: 1, description: 'Spug deploy target ID' },
                    app: { type: 'string', minLength: 1, maxLength: 128, description: 'Application key' },
                    env: { type: 'string', minLength: 1, maxLength: 128, description: 'Environment key' },
                    branch: { type: 'string', minLength: 1, maxLength: 256, description: 'Git branch name' },
                    commit: { type: 'string', minLength: 40, maxLength: 40, description: 'Full 40-character hexadecimal commit SHA' },
                    message: { type: 'string', maxLength: 512, description: 'Optional deployment description' },
                    approver_ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Optional approver user IDs' },
                    dedupe_open: { type: 'boolean', default: true, description: 'Reuse matching open request for same target and commit' },
                  },
                  required: ['branch', 'commit'],
                  additionalProperties: false,
                },
              },
            },
          },
          responses: { 200: { description: 'Deduplicated existing open request' }, 201: { description: 'Created deployment request' } },
        },
      },
      '/requests/{request_id}/review': {
        post: {
          operationId: 'request_review',
          summary: 'Approve or reject a pending Spug deployment request without triggering execution',
          parameters: [
            { name: 'request_id', in: 'path', required: true, description: 'Spug deployment request ID', schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    decision: { type: 'string', enum: ['approve', 'reject'], description: 'Review decision' },
                    reason: { type: 'string', maxLength: 512, description: 'Optional review reason' },
                    expected_commit: { type: 'string', minLength: 40, maxLength: 40, description: 'Expected 40-char commit SHA guard' },
                    actor_external_id: { type: 'string', maxLength: 128, description: 'External actor identifier for audit trail' },
                    callback_id: { type: 'string', maxLength: 128, description: 'Idempotency callback identifier' },
                  },
                  required: ['decision'],
                  additionalProperties: false,
                },
              },
            },
          },
          responses: { 200: { description: 'Review completed or already in target state' }, 409: { description: 'Commit mismatch or invalid state' } },
        },
      },
      '/requests/{request_id}/execute': {
        post: {
          operationId: 'request_execute',
          summary: 'Execute an approved Spug deployment request',
          'x-octopus': { timeout_ms: 300000 },
          parameters: [
            { name: 'request_id', in: 'path', required: true, description: 'Spug deployment request ID', schema: { type: 'string', minLength: 1, maxLength: 64 } },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    expected_commit: { type: 'string', minLength: 40, maxLength: 40, description: 'Expected 40-char commit SHA guard' },
                    wait: { type: 'boolean', default: false, description: 'Poll until deployment reaches a terminal state' },
                    timeout_sec: { type: 'integer', minimum: 1, maximum: 270, description: 'Maximum wait duration in seconds (max 270)' },
                  },
                  additionalProperties: false,
                },
              },
            },
          },
          responses: { 200: { description: 'Execution triggered or already dispatched' }, 409: { description: 'Commit mismatch or request not approved' } },
        },
      },
    },
  };
}

function validateSafePath(value, fieldName, { allowRequestId = false } = {}) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new HttpError(400, `${fieldName} must start with /`);
  }
  const stripped = allowRequestId ? value.replaceAll('{request_id}', '1') : value;
  if (stripped.includes('..') || stripped.includes('://') || /[?#\s\x00-\x1f\x7f]/.test(stripped)) {
    throw new HttpError(400, `${fieldName} contains invalid path characters`);
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

export function parseOptions(raw, { allowHosts } = {}) {
  if (raw === undefined) {
    throw new HttpError(400, 'Missing X-Octopus-Options header with upstream_url');
  }
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_OPTIONS_BYTES || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new HttpError(400, 'Invalid X-Octopus-Options encoding');
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) {
    throw new HttpError(400, 'Invalid X-Octopus-Options base64url payload');
  }
  let parsed;
  try { parsed = JSON.parse(decoded.toString('utf8')); }
  catch { throw new HttpError(400, 'X-Octopus-Options is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'X-Octopus-Options must be a JSON object');
  }

  if (typeof parsed.upstream_url !== 'string' || !parsed.upstream_url.trim()) {
    throw new HttpError(400, 'Option upstream_url is required');
  }
  const parsedUrl = URL.parse(parsed.upstream_url.trim());
  if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new HttpError(400, 'Option upstream_url must be a valid http(s) URL without credentials or query string');
  }
  if (isBlockedMetadataOrLinkLocal(parsedUrl.hostname)) {
    throw new HttpError(400, 'Option upstream_url points to a blocked host');
  }
  const allowHostSet = allowHosts instanceof Set ? allowHosts : normalizeAllowHosts(allowHosts);
  if (allowHostSet.size > 0) {
    if (!hostMatchesAllowlist(parsedUrl, allowHostSet)) {
      throw new HttpError(400, 'Option upstream_url host is not in allowlist');
    }
  } else if (isLoopbackHostname(parsedUrl.hostname)) {
    throw new HttpError(400, 'Option upstream_url loopback host requires explicit allow_hosts');
  }
  const upstream_url = parsedUrl.href.replace(/\/+$/, '');

  const api_mode = parsed.api_mode ?? 'personal';
  if (typeof api_mode !== 'string' || !API_MODES.has(api_mode)) {
    throw new HttpError(400, 'Option api_mode must be personal or web');
  }

  const rawPrefix = parsed.api_prefix ?? '/api/apis/personal';
  const api_prefix = validateSafePath(rawPrefix, 'api_prefix');

  let review_path;
  if (parsed.review_path !== undefined && parsed.review_path !== '') {
    review_path = validateSafePath(parsed.review_path, 'review_path', { allowRequestId: true });
    if (parsed.review_path.endsWith('/') && !review_path.endsWith('/')) review_path += '/';
  }

  const poll_interval_sec = parsed.poll_interval_sec ?? 0;
  if (typeof poll_interval_sec !== 'number' || !Number.isFinite(poll_interval_sec) || poll_interval_sec < 0 || poll_interval_sec > 300) {
    throw new HttpError(400, 'Option poll_interval_sec must be a number between 0 and 300');
  }

  return { upstream_url, api_mode, api_prefix, review_path, poll_interval_sec };
}

function parseIntParam(raw, name, { min, max, fallback }) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const str = Array.isArray(raw) ? raw[0] : String(raw);
  if (!/^-?\d+$/.test(str)) throw new HttpError(400, `Parameter ${name} must be an integer`);
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new HttpError(400, `Parameter ${name} must be between ${min} and ${max}`);
  }
  return num;
}

function parseBoolParam(raw, name) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val === true || val === 'true' || val === '1') return true;
  if (val === false || val === 'false' || val === '0') return false;
  throw new HttpError(400, `Parameter ${name} must be a boolean`);
}

function firstParam(query, name) {
  const val = query[name];
  if (val === undefined || val === null) return undefined;
  return Array.isArray(val) ? val[0] : String(val);
}

async function readJsonBody(req, { optional = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body exceeds 256 KiB limit');
    chunks.push(chunk);
  }
  if (!size) {
    if (optional) return {};
    throw new HttpError(400, 'Request body cannot be empty');
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Request body must be valid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return body;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function buildSpugEventFrame(eventType, dedupeKey, req, actorId) {
  const topActorId = actorId ? String(actorId).trim().slice(0, 128) : '';
  const payload = {
    request_id: String(req.id),
    ...(typeof req.deploy_id === 'number' ? { deploy_id: req.deploy_id } : {}),
    app_key: req.app_key,
    env_key: req.env_key,
    branch: req.branch,
    commit: req.commit,
    status: req.status,
    status_alias: req.status_alias,
    terminal: req.terminal,
    success: req.success,
    reason: (req.reason || '').slice(0, 512),
    ...(topActorId ? { actor_id: topActorId } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_EVENT_PAYLOAD_BYTES) {
    payload.reason = '';
  }
  return {
    type: 'event',
    event_type: eventType,
    dedupe_key: dedupeKey,
    ...(topActorId ? { actor_id: topActorId } : {}),
    payload,
  };
}

export function createSpugServer({
  baseUrl,
  fetchImpl,
  pollWaitMs = 3000,
  pollIntervalScaleMs = 1000,
  requestTimeoutMs = 20_000,
  allowHosts = [],
  connectorSecret = '',
  pollCheckpointTtlMs = DEFAULT_POLL_CHECKPOINT_TTL_MS,
} = {}) {
  const allowHostSet = normalizeAllowHosts(allowHosts);
  const expectedSecret = typeof connectorSecret === 'string' ? connectorSecret.trim() : '';
  const client = createSpugClient({ fetchImpl, pollWaitMs, requestTimeoutMs });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BODY_BYTES + 4096,
    handleProtocols: protocols => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });
  const activePollers = new Set();
  // Persist polling checkpoints across short WS reconnects (bounded & TTL-pruned).
  const pollCheckpoints = new Map();

  function checkCallerSecret(req) {
    if (!expectedSecret) return;
    const raw = req.headers['x-connector-secret'];
    const headerVal = Array.isArray(raw) ? raw[0] : raw;
    if (!constantTimeSecretEqual(headerVal, expectedSecret)) {
      throw new HttpError(401, 'Invalid or missing X-Connector-Secret header');
    }
  }

  function acquirePollCheckpoint(key) {
    const now = Date.now();
    for (const [existingKey, entry] of pollCheckpoints) {
      if (now - entry.updatedAt > pollCheckpointTtlMs) {
        pollCheckpoints.delete(existingKey);
      }
    }
    const existing = pollCheckpoints.get(key);
    if (existing) {
      existing.updatedAt = now;
      return { seen: existing.seen, seeded: true, entry: existing };
    }
    if (pollCheckpoints.size >= MAX_POLL_CHECKPOINTS) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, entry] of pollCheckpoints) {
        if (entry.updatedAt < oldestTime) {
          oldestTime = entry.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) pollCheckpoints.delete(oldestKey);
    }
    const entry = { seen: new Map(), updatedAt: now };
    pollCheckpoints.set(key, entry);
    return { seen: entry.seen, seeded: false, entry };
  }

  async function dispatch(method, pathname, query, body, auth, options, signal) {
    const m = method.toUpperCase();
    if (m === 'GET' && pathname === '/me') {
      return { status: 200, body: await client.me(options, auth) };
    }
    if (m === 'GET' && pathname === '/targets') {
      const limit = parseIntParam(query.limit, 'limit', { min: 1, max: 200, fallback: 50 });
      const offset = parseIntParam(query.offset, 'offset', { min: 0, max: 100_000, fallback: 0 });
      return {
        status: 200,
        body: await client.targetsList(options, auth, {
          app: firstParam(query, 'app'),
          env: firstParam(query, 'env'),
          limit,
          offset,
        }),
      };
    }

    const versionsMatch = /^\/targets\/([^/]+)\/versions$/.exec(pathname);
    if (m === 'GET' && versionsMatch) {
      const deployId = decodeURIComponent(versionsMatch[1]);
      const kind = firstParam(query, 'kind');
      if (!kind || !VERSION_KINDS.has(kind)) {
        throw new HttpError(400, 'Parameter kind must be one of branches, tags, commits');
      }
      const limit = parseIntParam(query.limit, 'limit', { min: 1, max: 200, fallback: 50 });
      const offset = parseIntParam(query.offset, 'offset', { min: 0, max: 100_000, fallback: 0 });
      return {
        status: 200,
        body: await client.targetVersions(options, auth, deployId, {
          kind,
          ref: firstParam(query, 'ref'),
          ref_type: firstParam(query, 'ref_type'),
          limit,
          offset,
        }),
      };
    }

    const approversMatch = /^\/targets\/([^/]+)\/approvers$/.exec(pathname);
    if (m === 'GET' && approversMatch) {
      const deployId = decodeURIComponent(approversMatch[1]);
      return { status: 200, body: await client.targetApprovers(options, auth, deployId) };
    }

    if (m === 'GET' && pathname === '/deploy/preview') {
      const deployId = query.deploy_id !== undefined && query.deploy_id !== ''
        ? parseIntParam(query.deploy_id, 'deploy_id', { min: 1, max: 1_000_000_000, fallback: undefined })
        : undefined;
      const app = firstParam(query, 'app');
      const env = firstParam(query, 'env');
      const branch = firstParam(query, 'branch');
      const commit = firstParam(query, 'commit');
      if (!branch || !branch.trim()) throw new HttpError(400, 'Parameter branch is required');
      const selector = validateTargetSelector({ deploy_id: deployId, app, env });
      return {
        status: 200,
        body: await client.deployPreview(options, auth, {
          deploy_id: selector.deploy_id,
          app: selector.app,
          env: selector.env,
          branch: branch.trim(),
          commit,
        }),
      };
    }

    if (m === 'GET' && pathname === '/requests') {
      const limit = parseIntParam(query.limit, 'limit', { min: 1, max: 200, fallback: 50 });
      const offset = parseIntParam(query.offset, 'offset', { min: 0, max: 100_000, fallback: 0 });
      return {
        status: 200,
        body: await client.requestsList(options, auth, {
          app: firstParam(query, 'app'),
          env: firstParam(query, 'env'),
          status: firstParam(query, 'status'),
          mine: parseBoolParam(query.mine, 'mine'),
          limit,
          offset,
        }),
      };
    }

    const reqGetMatch = /^\/requests\/([^/]+)$/.exec(pathname);
    if (m === 'GET' && reqGetMatch) {
      const requestId = decodeURIComponent(reqGetMatch[1]);
      return { status: 200, body: await client.requestGet(options, auth, requestId) };
    }

    if (m === 'POST' && pathname === '/deploy/submit') {
      const payload = body ?? {};
      if (typeof payload.branch !== 'string' || !payload.branch.trim()) {
        throw new HttpError(400, 'Field branch is required');
      }
      if (typeof payload.commit !== 'string') {
        throw new HttpError(400, 'Field commit is required');
      }
      const selector = validateTargetSelector({
        deploy_id: payload.deploy_id,
        app: payload.app,
        env: payload.env,
      });
      if (payload.dedupe_open !== undefined && typeof payload.dedupe_open !== 'boolean') {
        throw new HttpError(400, 'Field dedupe_open must be a boolean');
      }
      return client.deploySubmit(options, auth, {
        deploy_id: selector.deploy_id,
        app: selector.app,
        env: selector.env,
        branch: payload.branch.trim(),
        commit: payload.commit,
        message: payload.message,
        approver_ids: payload.approver_ids,
        dedupe_open: payload.dedupe_open ?? true,
      });
    }

    const reqReviewMatch = /^\/requests\/([^/]+)\/review$/.exec(pathname);
    if (m === 'POST' && reqReviewMatch) {
      const requestId = decodeURIComponent(reqReviewMatch[1]);
      const payload = body ?? {};
      if (payload.decision !== 'approve' && payload.decision !== 'reject') {
        throw new HttpError(400, 'Field decision must be approve or reject');
      }
      return {
        status: 200,
        body: await client.requestReview(options, auth, requestId, {
          decision: payload.decision,
          reason: payload.reason,
          expected_commit: payload.expected_commit,
          actor_external_id: payload.actor_external_id,
          callback_id: payload.callback_id,
        }),
      };
    }

    const reqExecMatch = /^\/requests\/([^/]+)\/execute$/.exec(pathname);
    if (m === 'POST' && reqExecMatch) {
      const requestId = decodeURIComponent(reqExecMatch[1]);
      const payload = body ?? {};
      if (payload.wait !== undefined && typeof payload.wait !== 'boolean') {
        throw new HttpError(400, 'Field wait must be a boolean');
      }
      if (payload.timeout_sec !== undefined && (!Number.isInteger(payload.timeout_sec) || payload.timeout_sec < 1)) {
        throw new HttpError(400, 'Field timeout_sec must be a positive integer');
      }
      return {
        status: 200,
        body: await client.requestExecute(options, auth, requestId, {
          expected_commit: payload.expected_commit,
          wait: payload.wait ?? false,
          timeout_sec: payload.timeout_sec,
        }, signal),
      };
    }

    throw new HttpError(404, 'Endpoint not found');
  }

  function startPolling(ws, auth, options) {
    if (!options.poll_interval_sec || options.poll_interval_sec <= 0) return () => {};
    const checkpointKey = `${options.upstream_url}\0${options.api_mode}\0${options.api_prefix}\0${auth.credHash}`;
    const checkpoint = acquirePollCheckpoint(checkpointKey);
    let seeded = checkpoint.seeded;
    let running = false;
    const seen = checkpoint.seen;
    const intervalMs = Math.max(50, Math.round(options.poll_interval_sec * pollIntervalScaleMs));

    const sendEvent = frame => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(frame));
      }
    };

    const tick = async () => {
      if (running || ws.readyState !== ws.OPEN) return;
      running = true;
      try {
        const { items } = await client.requestsList(options, auth, { limit: 100, offset: 0 });
        checkpoint.entry.updatedAt = Date.now();
        if (!seeded) {
          for (const item of items) {
            if (item.id) seen.set(item.id, item.status);
          }
          seeded = true;
          return;
        }
        for (const item of items) {
          if (!item.id) continue;
          const prev = seen.get(item.id);
          if (prev === undefined) {
            seen.set(item.id, item.status);
            sendEvent(buildSpugEventFrame('spug.request.created', `spug:req:${item.id}:created`, item, item.created_by));
            if (item.status === '1' || item.status === '-1') {
              sendEvent(buildSpugEventFrame('spug.request.reviewed', `spug:req:${item.id}:reviewed:${item.status}`, item, item.reviewed_by));
            }
            if (item.status === '3' || item.status === '-3') {
              sendEvent(buildSpugEventFrame('spug.deploy.finished', `spug:req:${item.id}:finished:${item.status}`, item));
            }
          } else if (prev !== item.status) {
            seen.set(item.id, item.status);
            if (prev === '0' && (item.status === '1' || item.status === '-1')) {
              sendEvent(buildSpugEventFrame('spug.request.reviewed', `spug:req:${item.id}:reviewed:${item.status}`, item, item.reviewed_by));
            }
            if (item.status === '3' || item.status === '-3') {
              sendEvent(buildSpugEventFrame('spug.deploy.finished', `spug:req:${item.id}:finished:${item.status}`, item));
            }
          }
        }
        // Keep bounded memory if many requests pass over long runs.
        if (seen.size > 2000) {
          const activeIds = new Set(items.map(i => i.id));
          for (const key of seen.keys()) {
            if (!activeIds.has(key)) seen.delete(key);
            if (seen.size <= 1000) break;
          }
        }
      } catch {
        console.error('[spug-connector] request polling tick failed');
      } finally {
        running = false;
      }
    };

    void tick();
    const timer = setInterval(() => { void tick(); }, intervalMs);
    timer.unref?.();
    const stop = () => {
      clearInterval(timer);
      activePollers.delete(stop);
    };
    activePollers.add(stop);
    return stop;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, connector: 'spug' });
        return;
      }
      checkCallerSecret(req);
      if (req.method === 'GET' && url.pathname === '/openapi.json') {
        const origin = baseUrl ?? `http://${req.headers.host || '127.0.0.1:8792'}`;
        sendJson(res, 200, openApi(origin));
        return;
      }

      const auth = parseAuthHeaders(req.headers);
      const options = parseOptions(req.headers['x-octopus-options'], { allowHosts: allowHostSet });
      const query = {};
      for (const [key, value] of url.searchParams) {
        if (Object.hasOwn(query, key)) {
          query[key] = Array.isArray(query[key]) ? [...query[key], value] : [query[key], value];
        } else {
          query[key] = value;
        }
      }
      const isOptionalBody = /^\/requests\/[^/]+\/execute$/.test(url.pathname);
      const body = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
        ? await readJsonBody(req, { optional: isOptionalBody })
        : undefined;

      const controller = new AbortController();
      req.on('close', () => { if (!res.writableEnded) controller.abort(); });

      const result = await dispatch(req.method ?? 'GET', url.pathname, query, body, auth, options, controller.signal);
      sendJson(res, result.status, result.body);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, ...error.extra });
        return;
      }
      console.error('[spug-connector] unhandled HTTP error');
      sendJson(res, 500, { error: 'Internal connector error' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const rejectUpgrade = (status, message) => {
      const payload = JSON.stringify({ error: message });
      socket.write(
        `HTTP/1.1 ${status} Error\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
      );
      socket.destroy();
    };

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws') {
      rejectUpgrade(404, 'WebSocket path not found');
      return;
    }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (!offered.includes(WS_PROTOCOL)) {
      rejectUpgrade(400, `Unsupported WebSocket subprotocol; expected ${WS_PROTOCOL}`);
      return;
    }

    let auth;
    let options;
    try {
      checkCallerSecret(req);
      auth = parseAuthHeaders(req.headers);
      options = parseOptions(req.headers['x-octopus-options'], { allowHosts: allowHostSet });
    } catch (error) {
      if (error instanceof HttpError) {
        rejectUpgrade(error.status, error.message);
        return;
      }
      rejectUpgrade(400, 'Invalid WebSocket handshake headers');
      return;
    }

    wss.handleUpgrade(req, socket, head, ws => {
      const controller = new AbortController();
      const stopPolling = startPolling(ws, auth, options);
      ws.on('close', () => {
        controller.abort();
        stopPolling();
      });
      ws.on('error', () => {
        controller.abort();
        stopPolling();
      });
      ws.on('message', async (raw, isBinary) => {
        if (isBinary) return;
        let frame;
        try { frame = JSON.parse(raw.toString('utf8')); }
        catch { return; }
        if (!frame || frame.type !== 'http_request' || typeof frame.id !== 'string') return;
        try {
          const result = await dispatch(
            String(frame.method ?? 'GET'),
            String(frame.path ?? '/'),
            frame.query && typeof frame.query === 'object' ? frame.query : {},
            frame.body ?? undefined,
            auth,
            options,
            controller.signal,
          );
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'http_response', id: frame.id, status: result.status, body: result.body }));
          }
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 500;
          const errBody = error instanceof HttpError
            ? { error: error.message, ...error.extra }
            : { error: 'Internal connector error' };
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'http_response', id: frame.id, status, body: errBody }));
          }
        }
      });
    });
  });

  const originalClose = server.close.bind(server);
  server.close = callback => {
    for (const stop of [...activePollers]) stop();
    for (const clientSocket of wss.clients) clientSocket.terminate();
    wss.close();
    return originalClose(callback);
  };

  return server;
}

export function parseCliArgs(argv) {
  let host = process.env.HOST || '127.0.0.1';
  let port = Number(process.env.PORT || 8792);
  let allowHostsRaw = process.env.SPUG_ALLOW_HOSTS || '';
  let connectorSecret = process.env.CONNECTOR_SECRET || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--allow-hosts' && argv[i + 1]) {
      allowHostsRaw = argv[++i];
    } else if (arg.startsWith('--allow-hosts=')) {
      allowHostsRaw = arg.slice('--allow-hosts='.length);
    } else if (arg === '--connector-secret' && argv[i + 1]) {
      connectorSecret = argv[++i];
    } else if (arg.startsWith('--connector-secret=')) {
      connectorSecret = arg.slice('--connector-secret='.length);
    }
  }
  const allowHosts = allowHostsRaw.split(',').map(s => s.trim()).filter(Boolean);
  return { host, port, allowHosts, connectorSecret };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { host, port, allowHosts, connectorSecret } = parseCliArgs(process.argv.slice(2));
  assertSafeBindHost(host, connectorSecret);
  const server = createSpugServer({
    baseUrl: process.env.BASE_URL || `http://${host}:${port}`,
    allowHosts,
    connectorSecret,
  });
  server.listen(port, host, () => {
    console.log(`spug connector listening on http://${host}:${port} (OpenAPI: /openapi.json, WS: /ws)`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
