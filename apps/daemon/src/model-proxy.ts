// 模型代理（docs/design.md 第 6.7.3 节）：容器里的 CLI 把模型请求发到 /ai/<提供商 id>/…，带本轮的 Agent 令牌；
// 这里换上真实 key 转发到提供商的地址，响应原样流式回传。真实 key 因此不进容器，自带工具打开也读不到。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveProviderUrl, type ProviderKeys, type ProviderRepository } from './ai-provider.ts';

import { classifyError, classifyStatus, pauseReason, type PauseCode } from './turn-failure.ts';

export const MODEL_PROXY_PREFIX = '/ai/';

// 认证头由这里换；逐跳的头和长度、压缩由 fetch 自己处理。
const DROP_REQUEST = new Set(['host', 'authorization', 'x-api-key', 'cookie', 'connection', 'keep-alive', 'proxy-authorization', 'te', 'upgrade', 'transfer-encoding', 'content-length', 'accept-encoding']);
// fetch 已经解压，长度和分块由 Node 重新决定。
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);

// 只收普通路径：拼到 base_url 后面不能经 .. 、反斜杠或编码过的分隔符走出它的前缀。
const PLAIN_PATH = /^(\/(?!\.{1,2}(\/|$))[\w.~:@-]+)*\/?$/;

export type ModelProxy = (caller: string, path: string, request: IncomingMessage, response: ServerResponse, signal?: AbortSignal) => Promise<void>;

function fail(response: ServerResponse, status: number, code: string, message: string) {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { code, message } }));
}

export type ProxyFailure = { kind: 'connection' | 'http'; status?: number; code: PauseCode; summary: string };
export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

// providerOf 给出调用者这一轮用的提供商；不在轮内时为 undefined。
export function createModelProxy({ repository, keys, providerOf, failureFor, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }: { repository: Pick<ProviderRepository, 'get'>; keys: Pick<ProviderKeys, 'read'>; providerOf: (caller: string) => string | undefined; failureFor?: (caller: string) => ((failure: ProxyFailure | undefined) => void) | undefined; connectTimeoutMs?: number }): ModelProxy {
  return async (caller, path, request, response, signal) => {
    const rest = path.slice(MODEL_PROXY_PREFIX.length);
    const slash = rest.search(/[/?]/);
    const id = slash < 0 ? rest : rest.slice(0, slash);
    // 只能用这一轮的提供商：令牌换不了别的提供商的 key。
    const provider = providerOf(caller) === id ? repository.get(id) : undefined;
    if (!provider || provider.auth !== 'api_key' || provider.api !== 'anthropic') return fail(response, 403, 'FORBIDDEN', '这一轮不能使用这个提供商');
    if (!PLAIN_PATH.test(slash < 0 ? '' : rest.slice(slash).split('?')[0])) return fail(response, 403, 'FORBIDDEN', '路径不合法');
    const record = failureFor?.(caller);
    const failed = (kind: ProxyFailure['kind'], code: PauseCode, status?: number) => record?.({ kind, status, code, summary: pauseReason(code).pause_message });
    const target = resolveProviderUrl(provider.base_url, slash < 0 ? '' : rest.slice(slash));
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined && !DROP_REQUEST.has(name)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const aborted = new AbortController();
    response.once('close', () => { if (!response.writableFinished) aborted.abort(); });
    const bodyless = request.method === 'GET' || request.method === 'HEAD';
    let upstream: Response;
    const stopped = signal ? AbortSignal.any([signal, aborted.signal]) : aborted.signal;
    // 仅限建连与等待首响应头阶段；拿到响应头后立即清除，不截断长流式正文。
    const connectAbort = new AbortController();
    const connectTimer = connectTimeoutMs > 0 ? setTimeout(() => connectAbort.abort(new Error('CONNECT_TIMEOUT')), connectTimeoutMs) : undefined;
    connectTimer?.unref();
    try {
      // key 不能作头的值时，异常信息里带着 key，所以也在这里捕获。
      const secret = keys.read(id);
      headers.set('authorization', `Bearer ${secret}`);
      headers.set('x-api-key', secret);
      upstream = await fetch(target, {
        method: request.method, headers, redirect: 'manual',
        body: bodyless ? undefined : Readable.toWeb(request), duplex: 'half',
        signal: AbortSignal.any([stopped, connectAbort.signal]),
      });
    } catch (e) {
      if (stopped.aborted) return void response.destroy();
      // 不记地址和内容：错误信息只留类型。
      failed('connection', 'proxy_unreachable');
      const reason = connectAbort.signal.aborted ? 'ConnectTimeout' : (e instanceof Error ? e.name : typeof e);
      console.error(`模型代理连不上 ${id}：${reason}`);
      return fail(response, 502, 'UPSTREAM_UNAVAILABLE', '连不上 AI 提供商');
    } finally {
      clearTimeout(connectTimer);
    }
    if (upstream.ok) record?.(undefined);
    else failed('http', classifyStatus(upstream.status) ?? 'start_failed', upstream.status);
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => { if (!DROP_RESPONSE.has(name)) out[name] = value; });
    response.writeHead(upstream.status, out);
    if (!upstream.body) return void response.end();
    try {
      const body = Readable.fromWeb(upstream.body);
      if (upstream.ok) await pipeline(body, response);
      else {
        let sample = '';
        const inspect = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            if (sample.length < 4096) sample += chunk.subarray(0, 4096 - sample.length).toString();
            callback(null, chunk);
          },
          flush(callback) {
            const code = classifyError(sample);
            if (code) failed('http', code, upstream.status);
            callback();
          },
        });
        await pipeline(body, inspect, response);
      }
    } catch {
      // 客户端断开或令牌作废：连接已经断了，没有可回的。
      response.destroy();
    }
  };
}
