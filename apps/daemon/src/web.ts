// 界面静态文件：createDaemon 带 web 目录时只提供这个目录里的文件，见 docs/design.md 第 4.2.1 节。文件里没有数据，不要求登录；数据都经 cmd 入口。
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const TYPES: Partial<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const HEADERS = {
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; media-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG']);

// url 里的路径解码后逐段检查，再按真实路径确认还在目录内，符号链接指到目录外的也不提供。
function relativePath(url: string) {
  let path;
  try {
    path = decodeURIComponent(url.split('?')[0]);
  } catch {
    return undefined;
  }
  if (path === '/') return 'index.html';
  if (!path.startsWith('/')) return undefined;
  const segments = path.slice(1).split('/');
  if (segments.some(s => !s || s.startsWith('.') || s.includes('\\') || s.includes('\0'))) return undefined;
  return segments.join(sep);
}

const compress = promisify(gzip);
async function readAsset(file: string): Promise<{ content: Buffer; etag: string; gzip?: Promise<Buffer> }> {
  const content = await readFile(file);
  // 弱验证器用于同一内容的 identity 和 gzip 表示。
  const etag = `W/"${createHash('sha256').update(content).digest('base64url')}"`;
  return { content, etag };
}
const cache = new Map<string, { mtimeMs: number; size: number; asset: ReturnType<typeof readAsset> }>();

function acceptsGzip(header = '') {
  for (const encoding of header.split(',')) {
    const [name, ...params] = encoding.split(';');
    if (name.trim().toLowerCase() !== 'gzip') continue;
    const quality = params.find(param => /^\s*q\s*=/i.test(param));
    return quality === undefined || Number(quality.split('=')[1]) > 0;
  }
  return false;
}

// 回复了文件返回 true；不提供时不回复，返回 false，由调用方按未知入口处理。
export async function serveWebFile(root: string, url: string, response: ServerResponse) {
  const relative = relativePath(url);
  const type = relative && TYPES[extname(relative)];
  if (!relative || !type) return false;
  let asset;
  try {
    const [top, file] = await Promise.all([realpath(root), realpath(join(root, relative))]);
    if (!file.startsWith(top + sep)) return false;
    const info = await stat(file);
    if (!info.isFile()) return false;
    const { mtimeMs, size } = info;
    let entry = cache.get(file);
    if (!entry || entry.mtimeMs !== mtimeMs || entry.size !== size) {
      entry = { mtimeMs, size, asset: readAsset(file) };
      cache.set(file, entry);
    }
    try {
      asset = await entry.asset;
    } catch (error) {
      if (cache.get(file) === entry) cache.delete(file);
      throw error;
    }
  } catch (e) {
    if (e instanceof Error && 'code' in e && typeof e.code === 'string' && MISSING.has(e.code)) return false;
    throw e;
  }
  const vary = type.startsWith('text/') || type.startsWith('application/json;') || type === 'image/svg+xml';
  const headers = { ...HEADERS, etag: asset.etag, ...(vary ? { vary: 'Accept-Encoding' } : {}) };
  const request = response.req;
  const validator = request.headers['if-none-match'];
  if (validator?.split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === asset.etag.slice(2))) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const compressed = vary && acceptsGzip(request.headers['accept-encoding']);
  const content = compressed ? await (asset.gzip ??= compress(asset.content)) : asset.content;
  response.writeHead(200, { ...headers, 'content-type': type, 'content-length': content.length, ...(compressed ? { 'content-encoding': 'gzip' } : {}) });
  response.end(content);
  return true;
}
