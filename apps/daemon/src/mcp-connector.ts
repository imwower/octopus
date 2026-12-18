// mcp 程序（进程内第一版，docs/design.md 第 6.1.1、6.2.1 节）：经 HTTP 方式的 MCP（Streamable HTTP）读工具列表、调用工具。
// 每次读取、调用各开一个会话：initialize、initialized 通知、请求，最后 DELETE 结束会话，不复用连接。响应可以是 JSON，也可以是 SSE。
// 没有固定 cmd，工具由扩展程序读来。不做 stdio、旧的 HTTP+SSE 传输、resources、prompts、sampling 和断线续传；SSE 里对方发来的请求和通知不理会。
// 超时 30 秒（整个会话）、每个响应上限 2 MiB、不跟随跳转；错误只用固定措辞加状态码，响应里回显的令牌和请求头的值换掉（同 http 程序）。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { parseHttpUrl, type Connector } from './connector.ts';
import type { CredentialRef } from './apps.ts';
import type { credentialReader } from './credential.ts';
import type { CredentialRefresher } from './credential-refresh.ts';
import { MAX_BYTES, MAX_SCHEMA_BYTES, chunksOf, credentialAuth, parseHidden, requestFailure, textOf } from './http-connector.ts';

const MCP_CREDENTIAL_TYPES = ['token', 'headers'] as const;

// 发起时请求的版本；对方回的是这几个之一就接着用（工具的读取和调用在这几个版本里一样）。2026-07-28 起没有握手的版本不支持。
const PROTOCOL = '2025-11-25';
const PROTOCOLS = new Set([PROTOCOL, '2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_TOOLS = 500;
// 结束会话的 DELETE 单独等这么久：结果已经拿到，对方不回 DELETE 时不能让调用等到期限（审查 P2）。
const CLOSE_MS = 1000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const toolsPage = z.object({
  tools: z.array(z.object({ name: z.string().min(1), title: z.string().optional(), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()), annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(), 'x-octopus': z.object({ readOnly: z.boolean().optional(), canvasReadable: z.boolean().optional() }).optional() })),
  nextCursor: z.string().nullish(),
});

// SSE 的 data：按行拆，空行结束一个事件，多行 data 用换行接起来；data 为空的事件（如对方的预备事件）不算。
// 只要 data，事件名、id、retry 和注释不看。块的末尾是 \r 时先留着，下一块可能以 \n 开头，二者合起来是一个换行。
// 新到的文本里没有换行、前面也没留着 \r 时只拼接：长行分成很多小块发来时，每块都拆整段是二次方的（审查 P2）。
function sseData() {
  let pending = '';
  let data: string[] = [];
  return (text: string) => {
    if (!/[\r\n]/.test(text) && !pending.endsWith('\r')) {
      pending += text;
      return [];
    }
    pending += text;
    const cut = pending.endsWith('\r') ? pending.length - 1 : pending.length;
    const lines = pending.slice(0, cut).split(/\r\n|\r|\n/);
    pending = (lines.pop() ?? '') + pending.slice(cut);
    const out: string[] = [];
    for (const line of lines) {
      if (line === '') {
        if (data.join('') !== '') out.push(data.join('\n'));
        data = [];
      } else if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    return out;
  };
}

type Call = (method: string, params: Record<string, unknown>, uncertain?: boolean) => Promise<Record<string, unknown>>;

function extractSchema(node: unknown): unknown {
  if (!isRecord(node)) return undefined;
  const metadata = node['x-octopus'];
  if (isRecord(metadata) && Object.hasOwn(metadata, 'options_schema')) return metadata.options_schema ?? {};
  if (Object.hasOwn(node, 'x-octopus-service-schema') && node['x-octopus-service-schema'] !== undefined) return node['x-octopus-service-schema'];
  if (Object.hasOwn(node, 'options_schema') && node.options_schema !== undefined) return node.options_schema;
  return undefined;
}

function mcpAppSchema(init: Record<string, unknown>): unknown {
  const serverInfo = isRecord(init.serverInfo) ? init.serverInfo : undefined;
  for (const node of [init._meta, serverInfo, serverInfo?._meta]) {
    const candidate = extractSchema(node);
    if (candidate !== undefined) return candidate ?? {};
  }
  return null;
}

class McpUnauthorizedError extends Error {
  constructor() {
    super('对方返回 401');
    this.name = 'McpUnauthorizedError';
  }
}

export function createMcpConnector({ read, refresher, timeoutMs = 30_000 }: {
  read: ReturnType<typeof credentialReader>;
  refresher?: CredentialRefresher;
  timeoutMs?: number;
}): Connector {
  // 对这条请求的回答：不是 text/event-stream 的都按 JSON 解析成一条消息；text/event-stream 读到这条请求的响应为止，前面的通知和对方的请求不理会。
  // 响应要 id 相同、没有 method（对方发来的请求也带 id）。uncertain 见 session 的 call。
  async function replyOf(response: Response, id: number, secrets: string[], auth: Record<string, string>, uncertain: boolean) {
    const parse = (text: string): unknown => {
      try {
        return parseHidden(text, secrets, auth);
      } catch {
        throw new CmdError('EXECUTION_FAILED', `响应不是有效的 JSON（状态码 ${response.status}）`, { uncertain });
      }
    };
    const outcome = (message: unknown) => {
      if (!isRecord(message) || message.id !== id || 'method' in message) return undefined;
      if (isRecord(message.error)) {
        const code = z.number().safeParse(message.error.code);
        throw new CmdError('EXECUTION_FAILED', `对方返回错误${code.success ? `（代码 ${code.data}）` : ''}`);
      }
      if (isRecord(message.result)) return message.result;
      throw new CmdError('EXECUTION_FAILED', `响应不是有效的 JSON-RPC（状态码 ${response.status}）`, { uncertain });
    };
    if (!/text\/event-stream/i.test(response.headers.get('content-type') ?? '')) {
      const result = outcome(parse(await textOf(response, uncertain)));
      if (!result) throw new CmdError('EXECUTION_FAILED', `响应不是有效的 JSON-RPC（状态码 ${response.status}）`, { uncertain });
      return result;
    }
    const events = sseData();
    const decoder = new TextDecoder();
    for await (const chunk of chunksOf(response, uncertain)) {
      for (const data of events(decoder.decode(chunk, { stream: true }))) {
        const result = outcome(parse(data));
        if (result) return result;
      }
    }
    // 对方在给出响应前关掉了流：不做断线续传。
    throw new CmdError('EXECUTION_FAILED', '连接断开，没有拿到结果', { uncertain });
  }

  // 一个会话：握手后把 call 交给 run，结束时 DELETE。整个会话共用一个 30 秒的期限。
  async function session<T>({ base, auth, secrets }: { base: URL; auth: Record<string, string>; secrets: string[] }, signal: AbortSignal | undefined, run: (call: Call, init: Record<string, unknown>) => Promise<T>): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    // 协议的请求头放在后面，凭证里的同名请求头盖不掉它们。
    const headers: Record<string, string> = { ...auth, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    // 对方回了非 2xx 记失败；不跟随跳转，3xx 同样是失败。只有 5xx 在 uncertain 的请求上（tools/call）记结果不明：
    // 网关的 502、504 之类可能是对方已经执行了才出的错（审查 P2）；4xx 是对方明确拒绝。
    async function post(body: Record<string, unknown>, uncertain = false) {
      const response = await fetch(base, { method: 'POST', redirect: 'manual', signal: abort, headers, body: JSON.stringify(body) });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) throw new McpUnauthorizedError();
        throw new CmdError('EXECUTION_FAILED', `对方返回 ${response.status}`, { uncertain: uncertain && response.status >= 500, upstreamStatus: response.status });
      }
      // 会话 ID 在 initialize 的响应头里，之后每个请求都带上。
      const id = response.headers.get('mcp-session-id');
      if (id !== null && headers['mcp-session-id'] === undefined) headers['mcp-session-id'] = id;
      return response;
    }
    let last = 0;
    // uncertain：请求发出后超时、断开、超过上限、响应读不懂时对方可能已经处理了（tools/call），记结果不明，不重放（第 4.6 节）。
    const call: Call = async (method, params, uncertain = false) => {
      const id = last += 1;
      try {
        return await replyOf(await post({ jsonrpc: '2.0', id, method, params }, uncertain), id, secrets, auth, uncertain);
      } catch (e) {
        if (e instanceof McpUnauthorizedError) throw e;
        throw requestFailure(e, deadline, timeoutMs, uncertain);
      }
    };
    try {
      const init = await call('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'octopus', version: '0.1.0' } });
      if (typeof init.protocolVersion !== 'string' || !PROTOCOLS.has(init.protocolVersion)) throw new CmdError('EXECUTION_FAILED', '对方的 MCP 协议版本不支持');
      headers['mcp-protocol-version'] = init.protocolVersion;
      try {
        await (await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).body?.cancel();
      } catch (e) {
        if (e instanceof McpUnauthorizedError) throw e;
        throw requestFailure(e, deadline, timeoutMs, false);
      }
      return await run(call, init);
    } finally {
      // 结束会话的结果不影响这次读取或调用（协议允许对方回 405），出错不处理；最多等 CLOSE_MS。
      if (headers['mcp-session-id'] !== undefined && !abort.aborted) {
        await fetch(base, { method: 'DELETE', redirect: 'manual', signal: AbortSignal.timeout(CLOSE_MS), headers }).then(r => r.body?.cancel(), () => {});
      }
    }
  }

  async function withRefreshedSession<T>(
    ref: CredentialRef | null,
    base: URL,
    signal: AbortSignal | undefined,
    run: (call: Call, init: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const prepared = ref && refresher ? await refresher.prepare(ref, signal) : null;
    const initial = credentialAuth(read, ref, base, prepared ?? undefined);
    try {
      return await session({ base, auth: initial.auth, secrets: initial.secrets }, signal, run);
    } catch (e) {
      if (!(e instanceof McpUnauthorizedError)) throw e;
      if (ref && refresher && prepared) {
        const next = await refresher.refreshOnUnauthorized(ref, prepared.token, signal);
        if (next) {
          const rebuilt = credentialAuth(read, ref, base, next);
          const mergedSecrets = [...new Set([...initial.secrets, ...rebuilt.secrets])];
          try {
            return await session({ base, auth: rebuilt.auth, secrets: mergedSecrets }, signal, run);
          } catch (retryErr) {
            if (retryErr instanceof McpUnauthorizedError) {
              throw new CmdError('EXECUTION_FAILED', '对方返回 401', { upstreamStatus: 401 });
            }
            throw retryErr;
          }
        }
      }
      throw new CmdError('EXECUTION_FAILED', '对方返回 401', { upstreamStatus: 401 });
    }
  }

  return {
    manifest: () => ({ name: 'mcp', version: '1.0.0', credential_types: [...MCP_CREDENTIAL_TYPES], config: [], reads_target: true, cmds: [] }),
    health: async () => ({ status: 'running' }),
    // 工具列表有分页游标就读完。每个工具一条 cmd，op 记原工具名：daemon 会规范化 cmd 名，调用时要用原名。
    // 连 spec 指定的完整 MCP 地址；选了凭证时按纯凭证类型带认证头（第 6.1.1 节）。
    // 各页合计也以 2 MiB 为限，同 http 整份接口文档的上限：每页只在 2 MiB 以内，不限合计时 500 页能累计约 1 GB（审查 P1）。
    // 游标重复的报错：对方一直给同一个游标时不会停，要请求到期限（审查 P2）。
    read_target(ref, spec) {
      if (spec === undefined) throw new CmdError('INVALID_ARGUMENTS', 'mcp 的扩展程序须提供完整的服务器地址');
      const base = parseHttpUrl(spec, 'MCP 地址');
      return withRefreshedSession(ref, base, undefined, async (call, init) => {
      const options_schema = mcpAppSchema(init);
      const tools: z.output<typeof toolsPage>['tools'] = [];
      const cursors = new Set<string>();
      let size = 0;
      let cursor: string | undefined;
      do {
        const result = await call('tools/list', cursor === undefined ? {} : { cursor });
        size += Buffer.byteLength(JSON.stringify(result));
        if (size > MAX_BYTES) throw new CmdError('EXECUTION_FAILED', '工具列表超过 2 MiB');
        const page = toolsPage.safeParse(result);
        if (!page.success) throw new CmdError('EXECUTION_FAILED', '工具列表的格式不对');
        tools.push(...page.data.tools);
        if (tools.length > MAX_TOOLS) throw new CmdError('EXECUTION_FAILED', `工具过多：超过 ${MAX_TOOLS} 个`);
        if (cursor !== undefined) cursors.add(cursor);
        cursor = page.data.nextCursor ?? undefined;
        if (cursor !== undefined && cursors.has(cursor)) throw new CmdError('EXECUTION_FAILED', '工具列表的分页游标重复');
      } while (cursor !== undefined);
      const cmds = tools.map(({ name, title, description, inputSchema, annotations, 'x-octopus': metadata }) => {
        // 过大的 schema 不存，只留空对象占位，标为不支持（同 http 程序的接口文档上限）。
        const fits = Buffer.byteLength(JSON.stringify(inputSchema)) <= MAX_SCHEMA_BYTES;
        return {
          name,
          description: [description, title].find((s): s is string => typeof s === 'string' && s.trim() !== '') ?? name,
          input_schema: fits ? inputSchema : { type: 'object', properties: {}, additionalProperties: false },
          op: name,
          read_only: annotations?.readOnlyHint === true || metadata?.readOnly === true,
          ...(metadata?.canvasReadable === true ? { canvas_readable: true } : {}),
          ...(fits ? {} : { supported: false }),
        };
      });
      const info = z.object({ name: z.string(), version: z.string().optional(), description: z.string().optional() }).safeParse(init.serverInfo).data;
      return { cmds, options_schema, suggested_name: info?.name, version: info?.version, description: info?.description };
      });
    },
    // 工具调用一律当作可能改了对方的数据：请求发出后出错记结果不明。对方在结果里标了出错（isError）的记失败，内容不交出去。
    async execute({ cmd, arguments: args, op, credential_ref, endpoint, signal }) {
      if (!endpoint) throw new Error(`${cmd} 没有目标地址`);
      if (!op) throw new Error(`${cmd} 没有读到的工具名`);
      return withRefreshedSession(credential_ref, endpoint, signal, async call => {
        const result = await call('tools/call', { name: op, arguments: args }, true);
        if (result.isError === true) throw new CmdError('EXECUTION_FAILED', '对方的工具报告出错');
        return result;
      });
    },
    close: async () => {},
  };
}
