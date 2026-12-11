import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import { parseHttpUrl, type AppSchema } from './connector.ts';
import type { Register } from './index.ts';
import type { Store } from './store.ts';

export const fetchOptions: AppSchema = {
  auth: { mode: 'none' },
  fields: [
    { name: 'allow_domains', label: '允许域名', type: 'list' },
    { name: 'deny_domains', label: '禁止域名', type: 'list' },
    { name: 'proxy', label: '代理地址', type: 'url' },
    { name: 'timeout_sec', label: '超时秒数', type: 'number', default: 15, min: 1, max: 120 },
    { name: 'max_kb', label: '响应上限 (KB)', type: 'number', default: 2048, min: 16, max: 20480 },
  ],
};
const fetchConfig = z.object({
  allow_domains: z.array(z.string()).default([]), deny_domains: z.array(z.string()).default([]),
  proxy: z.string().optional(), timeout_sec: z.number().default(15), max_kb: z.number().default(2048),
});
// IPv4 和 IPv6 分表检查：Node.js 单表混加 ::ffff:0:0/96 时，check(ipv4, 'ipv4') 会内部映射成 ::ffff:<ipv4> 误拦所有公网 IPv4。
const V4_BLOCKLIST = new BlockList();
V4_BLOCKLIST.addSubnet('0.0.0.0', 8);
V4_BLOCKLIST.addSubnet('10.0.0.0', 8);
V4_BLOCKLIST.addSubnet('100.64.0.0', 10);
V4_BLOCKLIST.addSubnet('127.0.0.0', 8);
V4_BLOCKLIST.addSubnet('169.254.0.0', 16);
V4_BLOCKLIST.addSubnet('172.16.0.0', 12);
V4_BLOCKLIST.addSubnet('192.168.0.0', 16);
V4_BLOCKLIST.addSubnet('224.0.0.0', 4);
V4_BLOCKLIST.addSubnet('240.0.0.0', 4);

const V6_BLOCKLIST = new BlockList();
V6_BLOCKLIST.addAddress('::', 'ipv6');
V6_BLOCKLIST.addAddress('::1', 'ipv6');
V6_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
V6_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');
V6_BLOCKLIST.addSubnet('ff00::', 8, 'ipv6');
V6_BLOCKLIST.addSubnet('::ffff:0:0', 96, 'ipv6');

function isRestrictedIp(ip: string) {
  if (isIPv4(ip)) return V4_BLOCKLIST.check(ip, 'ipv4');
  if (isIPv6(ip)) return V6_BLOCKLIST.check(ip, 'ipv6');
  return true;
}

const normalizeHost = (host: string) => host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
function matches(host: string, domains: string[]) {
  return domains.some(domain => {
    const entry = normalizeHost(domain.trim());
    return entry.startsWith('*.') ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry;
  });
}

export async function resolveFetchAddress(url: URL, allow: string[], deny: string[], signal: AbortSignal, resolve: (host: string, options: { all: true }) => Promise<{ address: string; family: number }[]> = lookup) {
  const host = normalizeHost(url.hostname);
  const allowed = matches(host, allow);
  if (matches(host, deny) || (allow.length > 0 && !allowed)) throw new CmdError('FORBIDDEN', '抓取目标域名未获允许');
  if (!allowed && (host === 'localhost' || host.endsWith('.localhost'))) throw new CmdError('FORBIDDEN', '抓取目标是受限网络地址');
  const family = isIP(host);
  let addresses: { address: string; family: number }[];
  if (family) addresses = [{ address: host, family }];
  else {
    signal.throwIfAborted();
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    try {
      addresses = await Promise.race([
        resolve(host, { all: true }),
        new Promise<never>((_, reject) => { subscription = addAbortListener(signal, () => reject(signal.reason)); }),
      ]);
    } finally {
      subscription?.[Symbol.dispose]();
    }
  }
  if (!addresses.length) throw new CmdError('EXECUTION_FAILED', '无法解析抓取目标域名');
  if (!allowed && addresses.some(({ address }) => isRestrictedIp(address))) {
    throw new CmdError('FORBIDDEN', '抓取目标是受限网络地址');
  }
  return addresses[0];
}

const requestFor = (url: URL) => url.protocol === 'https:' ? httpsRequest : httpRequest;

function tunnel(proxy: URL, authority: string, signal: AbortSignal) {
  return new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const request = requestFor(proxy)(proxy, { method: 'CONNECT', path: authority, headers: { host: authority }, signal, agent: false });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new CmdError('EXECUTION_FAILED', '代理拒绝建立连接'));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.once('error', reject);
    request.end();
  });
}

async function get(url: URL, address: { address: string; family: number }, proxy: URL | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!proxy) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const request = requestFor(url)(url, { signal, agent: false, family: address.family,
        lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      }, resolve);
      request.once('error', reject);
      request.end();
    });
  }
  const secure = url.protocol === 'https:';
  const ip = address.family === 6 ? `[${address.address}]` : address.address;
  const socket = await tunnel(proxy, `${ip}:${url.port || (secure ? 443 : 80)}`, signal);
  try {
    signal.throwIfAborted();
    const host = normalizeHost(url.hostname);
    const connection = secure ? tlsConnect({ socket, host, servername: isIP(host) ? undefined : host }) : socket;
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const request = httpRequest({ path: `${url.pathname}${url.search}`, headers: { host: url.host },
        createConnection: () => connection, signal,
      }, resolve);
      request.once('error', reject);
      request.end();
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

const redirects = new Set([301, 302, 303, 307, 308]);
const safeUrl = (url: URL) => `${url.origin}${url.pathname}`;

export async function fetchDocument(raw: string, config: Record<string, unknown>, signal?: AbortSignal) {
  const options = fetchConfig.parse(config);
  const start = parseHttpUrl(raw, '抓取地址');
  const proxy = options.proxy === undefined ? undefined : parseHttpUrl(options.proxy, '代理地址');
  const timeout = AbortSignal.timeout(Math.round(options.timeout_sec * 1000));
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = start;
  try {
    for (let hops = 0; ; hops++) {
      const address = await resolveFetchAddress(url, options.allow_domains, options.deny_domains, abort);
      const response = await get(url, address, proxy, abort);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (redirects.has(status) && location !== undefined) {
        response.destroy();
        const next = URL.parse(location, url.href);
        if (hops === 5 || !next) throw new CmdError('EXECUTION_FAILED', '抓取重定向地址无效或次数过多');
        url = parseHttpUrl(next.href, '重定向地址');
        continue;
      }
      const limit = Math.floor(options.max_kb * 1024);
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      for await (const chunk of response) {
        const data = Buffer.from(chunk);
        const room = limit - bytes;
        if (data.length > room) {
          chunks.push(data.subarray(0, room));
          truncated = true;
          break;
        }
        chunks.push(data);
        bytes += data.length;
      }
      return { url: safeUrl(start), final_url: safeUrl(url), status, content_type: response.headers['content-type'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'), truncated };
    }
  } catch (error) {
    if (error instanceof CmdError) throw error;
    throw new CmdError('EXECUTION_FAILED', timeout.aborted ? '抓取超时' : '无法完成网页抓取');
  }
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const htmlText = (html: string) => html.replace(/<[^<>]*>/g, ' ').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
  if (!name.startsWith('#')) return Object.hasOwn(entities, name) ? entities[name] : match;
  const hex = name[1].toLowerCase() === 'x';
  const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
}).replace(/\s+/g, ' ').trim();

export function registerFetchApp(add: Register, store: Store) {
  const schema = z.strictObject({ url: z.string().trim().min(1) });
  const fetchUrl = (url: string, signal?: AbortSignal) => fetchDocument(url, store.getApp('fetch')?.config ?? {}, signal);
  add({ name: 'fetch.get', description: '读取网页或 HTTP 接口的文本响应。', schema, roles: ['worker'], grantable: true, risk: 'read',
    execute: ({ url }, { signal }) => fetchUrl(url, signal),
  });
  add({ name: 'fetch.page', description: '提取网页标题和可读正文。', schema, roles: ['worker'], grantable: true, risk: 'read',
    async execute({ url }, { signal }) {
      const { body, content_type, ...result } = await fetchUrl(url, signal);
      const html = body.replace(/<(script|style|noscript)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
      const title = htmlText(/<title\b[^<>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? '');
      return { ...result, title, text: htmlText(html.replace(/<head\b[^<>]*>[\s\S]*?(?:<\/head\s*>|$)/gi, '')) };
    },
  });
}
