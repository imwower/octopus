import { z } from 'zod';
import { agentAddress, LOCAL } from './address.ts';
import { agentId } from './host-cli.ts';
import type { Providers } from './ai-provider.ts';
import type { Daemon } from './index.ts';
import type { Log } from './log.ts';
import type { RunnerContainers, TurnExit, TurnRequest } from './runtime.ts';
import type { Store } from './store.ts';
import { classifyStatus, protocolFailure, type PauseCode } from './turn-failure.ts';

const fn = z.object({ name: z.string(), arguments: z.string() });
const toolCall = z.object({ id: z.string(), type: z.literal('function'), function: fn });
const historySchema = z.array(z.array(z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string() }),
  z.object({ role: z.literal('assistant'), content: z.string().nullable(), tool_calls: z.array(toolCall).optional() }),
  z.object({ role: z.literal('tool'), tool_call_id: z.string(), content: z.string() }),
])));
type History = z.infer<typeof historySchema>;
type Message = History[number][number];
type ToolCall = z.infer<typeof toolCall>;
type Usage = { input_tokens?: number; output_tokens?: number };
const usageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative().optional(),
  completion_tokens: z.number().int().nonnegative().optional(),
});
const chunkSchema = z.object({
  choices: z.array(z.object({
    index: z.number().optional(),
    finish_reason: z.string().nullish(),
    delta: z.object({
      content: z.string().nullish(),
      tool_calls: z.array(z.object({ index: z.number().int().nonnegative(), id: z.string().nullish(), function: fn.partial().nullish() })).nullish(),
    }).nullish(),
  })).optional(),
  usage: usageSchema.nullish(),
  error: z.unknown().optional(),
});
const argsSchema = z.record(z.string(), z.unknown());

class NativeFailure extends Error {
  readonly code?: PauseCode;
  readonly contextFull: boolean;
  constructor(message: string, code?: PauseCode, contextFull = false) {
    super(message);
    this.code = code;
    this.contextFull = contextFull;
  }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

// SSE events are separated by an empty line, not by fetch chunks. A CR at a
// chunk boundary may be the first half of a CRLF delimiter.
async function* sse(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lines: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let start = 0;
      for (const match of buffer.matchAll(/\r\n|\r(?!\n)|\n/g)) {
        const at = match.index;
        if (!done && match[0] === '\r' && at === buffer.length - 1) break;
        const line = buffer.slice(start, at);
        start = at + match[0].length;
        if (!line && lines.length) {
          const data = lines.join('\n');
          lines = [];
          yield data;
        } else if (line === 'data' || line.startsWith('data:')) {
          lines.push(line.slice(5).replace(/^ /, ''));
        }
      }
      buffer = buffer.slice(start);
      if (done) return;
    }
  } finally {
    // An interrupted fetch has already errored its body; cancellation is only cleanup.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function completion(response: Response, signal: AbortSignal, onText?: (text: string) => void, onUsage?: (usage: Usage) => void) {
  if (!response.body) throw new NativeFailure('OpenAI 兼容接口未返回流');
  let text = '';
  let finish: string | undefined;
  let done = false;
  let seenChoice = false;
  const calls = new Map<number, ToolCall>();
  for await (const data of sse(response.body)) {
    signal.throwIfAborted();
    if (data.trim() === '[DONE]') { done = true; break; }
    const parsed = chunkSchema.safeParse(parseJson(data));
    if (!parsed.success) throw new NativeFailure('OpenAI 兼容接口的流式数据格式无效');
    const chunk = parsed.data;
    if (chunk.error != null) throw new NativeFailure('OpenAI 兼容接口返回流式错误', protocolFailure(chunk.error));
    if (chunk.usage) onUsage?.({ input_tokens: chunk.usage.prompt_tokens, output_tokens: chunk.usage.completion_tokens });
    for (const choice of chunk.choices ?? []) {
      if ((choice.index ?? 0) !== 0) continue;
      seenChoice = true;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta;
      if (delta?.content) { text += delta.content; onText?.(delta.content); }
      for (const part of delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        call.id += part.id ?? '';
        call.function.name += part.function?.name ?? '';
        call.function.arguments += part.function?.arguments ?? '';
        calls.set(part.index, call);
      }
    }
  }
  signal.throwIfAborted();
  if (!seenChoice || (!done && !finish)) throw new NativeFailure('OpenAI 兼容接口的流式响应提前结束');
  if (finish && finish !== 'stop' && finish !== 'tool_calls') throw new NativeFailure('OpenAI 兼容接口未完成本次生成');
  const tools = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
  if ((finish === 'tool_calls' && !tools.length) || tools.some(call => !call.id || !call.function.name) || new Set(tools.map(call => call.id)).size !== tools.length) {
    throw new NativeFailure('OpenAI 兼容接口返回不完整或重复的工具调用');
  }
  return { text, tools };
}

const errorSchema = z.object({ error: z.object({ code: z.union([z.string(), z.number()]).nullish(), type: z.string().nullish(), param: z.string().nullish(), message: z.string().nullish() }) });

// Inspect a bounded prefix for compatibility signals. Never surface upstream error text.
async function errorDetails(response: Response) {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return errorSchema.safeParse(parseJson(body + decoder.decode())).data?.error;
      length += value.byteLength;
      if (length > 16 * 1024) return undefined;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

function chatRequest(baseUrl: string, key: string, signal: AbortSignal, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
  let includeUsage = true;
  return async (body: object) => {
    for (;;) {
      let response: Response;
      // 仅限建连与等待首响应头阶段；拿到响应头后立即清除，不截断长 SSE 流。
      const connectAbort = new AbortController();
      const connectTimer = connectTimeoutMs > 0 ? setTimeout(() => connectAbort.abort(new Error('CONNECT_TIMEOUT')), connectTimeoutMs) : undefined;
      connectTimer?.unref();
      try {
        response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.any([signal, connectAbort.signal]),
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({ ...body, stream: true, ...(includeUsage ? { stream_options: { include_usage: true } } : {}) }),
        });
      } catch {
        signal.throwIfAborted();
        throw new NativeFailure('无法连接 OpenAI 兼容接口', 'proxy_unreachable');
      } finally {
        clearTimeout(connectTimer);
      }
      if (response.ok) return response;
      const status = response.status;
      const details = status === 400 || status === 404 || status === 429 ? await errorDetails(response) : undefined;
      if (status !== 400 && status !== 404 && status !== 429) await response.body?.cancel();
      if (status === 400 && details?.code === 'context_length_exceeded') throw new NativeFailure('OpenAI 兼容接口上下文超限', undefined, true);
      if (status === 400 && includeUsage && (details?.param === 'stream_options' || details?.param === 'stream_options.include_usage' || /\bstream_options\b/.test(details?.message ?? ''))) {
        includeUsage = false;
        continue;
      }
      const code = protocolFailure(details) ?? classifyStatus(status);
      throw new NativeFailure(`OpenAI 兼容接口请求失败（HTTP ${status}）`, code);
    }
  };
}

export async function checkNativeOpenAi({ base_url, model, key }: { base_url: string; model: string; key: string }) {
  const signal = AbortSignal.timeout(15_000);
  const response = await chatRequest(base_url, key, signal)({ model, messages: [{ role: 'user', content: 'Reply with OK.' }] });
  await completion(response, signal);
}

// Like an ended MCP client, a canceled turn stops waiting even if a command
// cannot be canceled. The daemon still owns and audits that command.
async function toolOutcomes<T>(jobs: Promise<T>[], signal: AbortSignal) {
  const outcomes = Promise.allSettled(jobs);
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([outcomes, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function createNativeOpenAiRuntime({ providers, agentTools, history, abandonCalls, log, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS }: {
  providers: Providers;
  agentTools: Daemon['agentTools'];
  history: Store['nativeOpenAiHistory'];
  abandonCalls: (address: string) => void;
  log?: Pick<Log, 'write'>;
  connectTimeoutMs?: number;
}): RunnerContainers {
  const running = new Map<string, { abort: AbortController; result: Promise<TurnExit> }>();

  async function run(turn: TurnRequest, signal: AbortSignal): Promise<TurnExit> {
    const usage: Usage = {};
    let requests = 0;
    const result = (reason: 'completed' | 'waiting_approval' | 'interrupted' | 'failed', stderr = '', error?: PauseCode): TurnExit => {
      const ok = reason === 'completed' || reason === 'waiting_approval';
      return { code: ok ? 0 : 1, stdout: JSON.stringify({ is_error: !ok, terminal_reason: reason, num_turns: requests, usage, error }), stderr };
    };
    try {
      signal.throwIfAborted();
      const provider = providers.repository.get(turn.provider_id);
      if (provider?.api !== 'openai') throw new NativeFailure('原生运行器没有匹配的 OpenAI 兼容提供商', 'start_failed');
      if (!providers.keys.has(provider.id)) throw new NativeFailure('OpenAI 兼容提供商未配置密钥', 'auth_required');
      const request = chatRequest(provider.base_url, providers.keys.read(provider.id), signal, connectTimeoutMs);
      const address = agentAddress(turn.agent.name, turn.agent.channel);
      const stored = history.get(address, provider.id, turn.session_id);
      const previous = stored === undefined ? [] : historySchema.parse(parseJson(stored));
      const messages: Message[] = [{ role: 'user', content: turn.prompt }];
      const tools = agentTools.list(turn.token).map(({ name, description, inputSchema }) => ({
        type: 'function', function: { name, description, parameters: inputSchema },
      }));
      const save = () => history.set(address, provider.id, turn.session_id, JSON.stringify([...previous, messages]));
      turn.onReady?.();
      for (;;) {
        signal.throwIfAborted();
        let response: Response;
        try {
          response = await request({ model: turn.model, messages: [{ role: 'system', content: turn.system }, ...previous.flat(), ...messages], tools });
        } catch (error) {
          if (!(error instanceof NativeFailure && error.contextFull && previous.length)) throw error;
          previous.shift();
          continue;
        }
        requests++;
        let requestUsage: Usage = {};
        let model: Awaited<ReturnType<typeof completion>>;
        try {
          model = await completion(response, signal, turn.onTextDelta, entry => {
            for (const key of ['input_tokens', 'output_tokens'] as const) if (entry[key] !== undefined) requestUsage[key] = entry[key];
          });
        } finally {
          let updated = false;
          for (const key of ['input_tokens', 'output_tokens'] as const) {
            const count = requestUsage[key];
            if (count !== undefined) {
              usage[key] = (usage[key] ?? 0) + count;
              updated = true;
            }
          }
          if (updated) turn.onUsage?.({ ...usage });
        }
        messages.push({ role: 'assistant', content: model.text || null, ...(model.tools.length ? { tool_calls: model.tools } : {}) });
        if (!model.tools.length) {
          save();
          return result('completed');
        }
        turn.onToolBoundary?.();
        const outcomes = await toolOutcomes(model.tools.map(async call => {
          const args = argsSchema.safeParse(parseJson(call.function.arguments));
          if (!args.success) return { content: JSON.stringify({ error: { code: 'INVALID_ARGUMENTS', message: '工具参数须为有效的 JSON 对象' } }), waiting: false, sleeping: false };
          return agentTools.call(turn.token, signal, call.function.name, args.data);
        }), signal);
        signal.throwIfAborted();
        let waiting = false;
        let sleeping = false;
        for (const [index, outcome] of outcomes.entries()) {
          if (outcome.status === 'rejected') throw new NativeFailure('OpenAI 原生工具执行失败');
          waiting ||= outcome.value.waiting;
          sleeping ||= outcome.value.sleeping;
          messages.push({ role: 'tool', tool_call_id: model.tools[index].id, content: outcome.value.content });
        }
        if (waiting || sleeping) {
          save();
          return result(waiting ? 'waiting_approval' : 'completed');
        }
      }
    } catch (error) {
      if (signal.aborted) return result('interrupted');
      const failure = error instanceof NativeFailure ? error : new NativeFailure('OpenAI 原生轮次处理失败');
      log?.write('error', 'native-openai', failure.message);
      return result('failed', failure.message, failure.code);
    }
  }

  async function kill(id: string) {
    const active = running.get(id);
    active?.abort.abort();
    await active?.result;
  }

  return {
    start(turn) {
      const id = agentId(turn.agent);
      const abort = new AbortController();
      const signal = turn.signal ? AbortSignal.any([abort.signal, turn.signal]) : abort.signal;
      const onAbort = () => {
        try { abandonCalls(agentAddress(turn.agent.name, turn.agent.channel)); }
        catch { log?.write('error', 'native-openai', '中断时无法写入未决调用审计'); }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const result = run(turn, signal).finally(() => {
        signal.removeEventListener('abort', onAbort);
        running.delete(id);
      });
      running.set(id, { abort, result });
      return result;
    },
    kill,
    async removeVolume(id) { await kill(id); history.deleteByAgent(`${id}.${LOCAL}`); },
    async sweep() {},
    async stop() { await Promise.all([...running.keys()].map(kill)); },
  };
}
