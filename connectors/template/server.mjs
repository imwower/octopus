import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_OPTIONS_BYTES = 8192;
const ENVIRONMENTS = new Set(['dev', 'staging', 'prod']);
const HERE = dirname(fileURLToPath(import.meta.url));
const OPENAPI_TEMPLATE = JSON.parse(readFileSync(join(HERE, 'openapi.json'), 'utf8'));

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function loadOpenApi(baseUrl) {
  const doc = structuredClone(OPENAPI_TEMPLATE);
  if (baseUrl) {
    doc.servers = [{ url: baseUrl }];
    const baseField = doc['x-octopus']?.options_schema?.fields?.find(field => field.name === 'base_url');
    if (baseField) baseField.default = baseUrl;
  }
  return doc;
}

function parseOptions(raw) {
  const defaults = { environment: 'dev', default_tag: 'general' };
  if (raw === undefined) return defaults;
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_OPTIONS_BYTES || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    throw new HttpError(400, 'X-Octopus-Options 编码无效');
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) throw new HttpError(400, 'X-Octopus-Options 编码无效');
  let parsed;
  try { parsed = JSON.parse(decoded.toString('utf8')); }
  catch { throw new HttpError(400, 'X-Octopus-Options 不是有效的 JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'X-Octopus-Options 必须是 JSON 对象');
  }
  const environment = parsed.environment ?? defaults.environment;
  if (typeof environment !== 'string' || !ENVIRONMENTS.has(environment)) {
    throw new HttpError(400, '选项 environment 必须为 dev、staging 或 prod');
  }
  const default_tag = parsed.default_tag ?? defaults.default_tag;
  if (typeof default_tag !== 'string' || !default_tag.trim() || default_tag.length > 64) {
    throw new HttpError(400, '选项 default_tag 必须为 1–64 字符的非空字符串');
  }
  return { environment, default_tag: default_tag.trim() };
}

function checkBearerToken(header, expectedToken) {
  if (!expectedToken) return;
  const match = /^Bearer (\S+)$/i.exec(header ?? '');
  if (!match) throw new HttpError(401, '缺少有效的 Bearer 令牌');
  const actual = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(401, 'Bearer 令牌无效');
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体超过 64 KiB 上限');
    chunks.push(chunk);
  }
  if (!size) throw new HttpError(400, '请求体不能为空');
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, '请求体不是有效的 JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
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

export function createConnectorServer({ baseUrl, token = '' } = {}) {
  const items = [
    { id: 'item_1', title: '示例条目', tag: 'general', environment: 'dev', created_at: new Date().toISOString() },
  ];
  let nextId = 2;

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/openapi.json') {
        const origin = baseUrl ?? `http://${req.headers.host || '127.0.0.1:8791'}`;
        sendJson(res, 200, loadOpenApi(origin));
        return;
      }

      checkBearerToken(req.headers.authorization, token);
      const options = parseOptions(req.headers['x-octopus-options']);

      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'demo_connector', environment: options.environment });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/items') {
        const tag = url.searchParams.get('tag');
        const rawLimit = url.searchParams.get('limit');
        let limit = 20;
        if (rawLimit !== null) {
          if (!/^\d{1,3}$/.test(rawLimit)) throw new HttpError(400, '参数 limit 必须为 1–100 的整数');
          limit = Number(rawLimit);
          if (limit < 1 || limit > 100) throw new HttpError(400, '参数 limit 必须为 1–100 的整数');
        }
        const filtered = items
          .filter(item => item.environment === options.environment && (!tag || item.tag === tag))
          .slice(0, limit);
        sendJson(res, 200, { environment: options.environment, count: filtered.length, items: filtered });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/items') {
        const body = await readJsonBody(req);
        const allowedKeys = new Set(['title', 'tag', 'simulate_error']);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) throw new HttpError(400, `存在不支持的参数：${key}`);
        }
        if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 120) {
          throw new HttpError(400, '参数 title 必须为 1–120 字符的非空字符串');
        }
        if (body.tag !== undefined && (typeof body.tag !== 'string' || !body.tag.trim() || body.tag.length > 64)) {
          throw new HttpError(400, '参数 tag 必须为 1–64 字符的非空字符串');
        }
        if (body.simulate_error === true) {
          throw new HttpError(422, '模拟业务校验失败', {
            exit_code: 2,
            stdout: '',
            stderr: `title "${body.title.trim()}" rejected by demo rule`,
          });
        }
        const item = {
          id: `item_${nextId++}`,
          title: body.title.trim(),
          tag: body.tag?.trim() || options.default_tag,
          environment: options.environment,
          created_at: new Date().toISOString(),
        };
        items.push(item);
        sendJson(res, 201, { item, event_preview: { event_type: 'demo_connector.item_created', payload: item } });
        return;
      }

      sendJson(res, 404, { error: '接口不存在' });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, ...error.extra });
        return;
      }
      // 不向客户端或日志暴露原始异常堆栈与请求头。
      console.error('[demo_connector] request failed');
      sendJson(res, 500, { error: '服务内部错误' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8791);
  const token = process.env.DEMO_CONNECTOR_TOKEN || '';
  const server = createConnectorServer({ baseUrl: process.env.BASE_URL || `http://${host}:${port}`, token });
  server.listen(port, host, () => {
    console.log(`demo_connector listening on http://${host}:${port} (OpenAPI: /openapi.json)`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
