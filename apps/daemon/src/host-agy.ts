import { protocolFailure } from './turn-failure.ts';
import { z } from 'zod';
import { createActivitySnippet, safeToolName } from './agent-activity.ts';
import { createHostCliRuntime, hostTurnResult, isRecord, reportActivity, type HostCliOptions } from './host-codex.ts';
import type { RunnerContainers, TurnRequest } from './runtime.ts';

const effortOption = z.object({ id: z.string(), currentValue: z.string().optional(), options: z.array(z.object({ value: z.string() })) });
const OCTOPUS_MCP_TOOLS = new Set(['discover', 'describe', 'execute', 'execute_batch']);

function isOctopusToolCall(call: unknown): boolean {
  if (!isRecord(call)) return false;
  if (call.name === 'call_mcp_tool') {
    return isRecord(call.args) && call.args.ServerName === 'octopus'
      && typeof call.args.ToolName === 'string' && OCTOPUS_MCP_TOOLS.has(call.args.ToolName);
  }
  if (typeof call.name === 'string' && call.name.startsWith('mcp_octopus_') && OCTOPUS_MCP_TOOLS.has(call.name.slice('mcp_octopus_'.length))) {
    return true;
  }
  const meta = isRecord(call._meta) ? call._meta : undefined;
  return meta?.mcpServerName === 'octopus' && typeof meta.toolName === 'string' && OCTOPUS_MCP_TOOLS.has(meta.toolName);
}

function agyEffortOption(configOptions: unknown, effort: TurnRequest['effort']) {
  if (!effort || !Array.isArray(configOptions)) return undefined;
  for (const item of configOptions) {
    const option = effortOption.safeParse(item);
    if (!option.success || !['thought_level', 'thinking', 'reasoning'].includes(option.data.id)) continue;
    const level = option.data.options.find(({ value }) => value.toLowerCase() === effort);
    if (level) return { configId: option.data.id, value: level.value, currentValue: option.data.currentValue };
  }
  return undefined;
}

interface SessionConfig {
  configOptions?: unknown;
}

function extractAgyUsage(source: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ['usage', 'tokenUsage', 'token_usage'] as const) {
    const value = source[key];
    if (!isRecord(value)) continue;
    if (isRecord(value.last) && Object.keys(value.last).length > 0) return value.last;
    if (Object.keys(value).length > 0) return value;
  }
  if (source.sessionUpdate === 'usage_update') {
    const direct: Record<string, unknown> = {};
    for (const key of ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'total_tokens', 'totalTokens', 'used', 'size'] as const) {
      if (typeof source[key] === 'number' && Number.isFinite(source[key])) direct[key] = source[key];
    }
    if (Object.keys(direct).length > 0) return direct;
  }
  return undefined;
}

function extractAgyChunkText(update: Record<string, unknown>): string {
  const { content, delta, text } = update;
  if (typeof content === 'string') return content;
  if (isRecord(content) && content.type === 'text' && typeof content.text === 'string') return content.text;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') out += part.text;
    }
    return out;
  }
  if (typeof delta === 'string') return delta;
  if (typeof text === 'string') return text;
  return '';
}

const SAFE_AGY_TOOL_STATUSES = new Set(['pending', 'in_progress', 'running', 'completed', 'done', 'failed', 'error', 'cancelled', 'canceled']);

function extractAgyToolLabel(update: Record<string, unknown>): string | undefined {
  const call = isRecord(update.toolCall) ? update.toolCall : update;
  if (call.name === 'call_mcp_tool' && isRecord(call.args)) {
    const tool = safeToolName(call.args.ToolName);
    if (tool) return tool;
  }
  const meta = isRecord(call._meta) ? call._meta : undefined;
  const metaTool = safeToolName(meta?.toolName);
  if (metaTool) return metaTool;
  for (const key of ['name', 'kind'] as const) {
    const label = safeToolName(call[key]);
    if (label) return label;
  }
  return undefined;
}

export function createHostAgyRuntime(options: HostCliOptions): RunnerContainers {
  return createHostCliRuntime('Agy', options, true, turn => ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false',
    ...(turn.disableBuiltinTools ? [] : ['--dangerously-skip-permissions'])],
    async ({ fresh, rpc, request, cwd, mcp, turn, resume, interrupt, isRevoked, session: cached, setSession, retryLostSession }) => {
      let sessionId: string | undefined;
      let prompting = false;
      rpc.onRequest(async (method, params) => {
        if (method !== 'session/request_permission') throw Object.assign(new Error('Method not found'), { code: -32601 });
        if (!isRecord(params) || !sessionId || params.sessionId !== sessionId || !Array.isArray(params.options)) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const options = params.options.filter(isRecord);
        const octopus = isOctopusToolCall(params.toolCall);
        const approve = prompting && !isRevoked() && (!turn.disableBuiltinTools || octopus);
        const priorities = approve ? ['allow_once'] : turn.disableBuiltinTools ? ['reject_once'] : ['reject_once', 'reject', 'reject_always'];
        for (const kind of priorities) {
          const selection = options.find(option => option.kind === kind && typeof option.optionId === 'string');
          if (selection) return { outcome: { outcome: 'selected', optionId: selection.optionId } };
        }
        return { outcome: { outcome: 'cancelled' } };
      });
      if (fresh) await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'octopus', version: '0.1.0' },
      });
      const params = {
        cwd,
        mcpServers: [{ type: 'http', name: 'octopus', url: mcp.url, headers: [{ name: 'Authorization', value: mcp.authorization }] }],
        _meta: { antigravity: { systemPrompt: { append: turn.system } } },
      };
      const session = cached ?? await resume(
        async sessionId => ({ ...await request<SessionConfig>('session/resume', { sessionId, ...params }), id: sessionId }),
        async () => {
          const { sessionId, configOptions } = await request<SessionConfig & { sessionId: string }>('session/new', params);
          return { id: sessionId, configOptions };
        },
        created => created.id,
      );
      sessionId = session.id;
      setSession(session);
      let promptFinished = false;
      let receivedUpdate = false;
      try {
        let modelOptionsChanged = false;
        if (turn.model !== cached?.model) {
          const applied = await request<SessionConfig>('session/set_config_option', { sessionId, configId: 'model', value: turn.model });
          if (applied?.configOptions !== undefined) {
            session.configOptions = applied.configOptions;
            modelOptionsChanged = true;
          }
        }
        const effort = agyEffortOption(session.configOptions, turn.effort);
        if (effort) {
          const { currentValue, ...selection } = effort;
          if (turn.effort !== cached?.effort || (modelOptionsChanged && currentValue !== undefined && currentValue !== effort.value)) {
            await request('session/set_config_option', { sessionId, ...selection });
          }
        }
        setSession({ ...session, model: turn.model, effort: turn.effort });
        let observedUsage: Record<string, unknown> | undefined;
        const snippet = createActivitySnippet(96, turn.token);
        let lastStreamKind: 'message' | 'thought' | undefined;
        rpc.on('session/update', params => {
          if (!isRecord(params) || params.sessionId !== sessionId || !isRecord(params.update)) return;
          if (!prompting) return;
          receivedUpdate = true;
          const updateUsage = extractAgyUsage(params.update) ?? extractAgyUsage(params);
          if (updateUsage) {
            observedUsage = updateUsage;
            turn.onUsage?.(updateUsage);
          }
          const update = params.update.sessionUpdate;
          if (update === 'tool_call') {
            snippet.reset();
            lastStreamKind = undefined;
            const label = extractAgyToolLabel(params.update);
            reportActivity(turn, label ? `调用 ${label}` : 'Agy · tool_call');
            turn.onToolBoundary?.();
          } else if (update === 'tool_call_update') {
            const label = extractAgyToolLabel(params.update);
            const rawStatus = typeof params.update.status === 'string' ? params.update.status.trim().toLowerCase() : '';
            const status = SAFE_AGY_TOOL_STATUSES.has(rawStatus) ? rawStatus : '';
            reportActivity(turn, label ? (status ? `${label} · ${status}` : label) : (status ? `Agy · ${status}` : 'Agy · tool_call_update'));
          } else if (update === 'agent_thought_chunk') {
            if (lastStreamKind !== 'thought') {
              snippet.reset();
              lastStreamKind = 'thought';
            }
            const line = snippet.push(extractAgyChunkText(params.update));
            reportActivity(turn, line || 'Agy · agent_thought_chunk');
          } else if (update === 'agent_message_chunk') {
            if (lastStreamKind !== 'message') {
              snippet.reset();
              lastStreamKind = 'message';
            }
            const chunk = extractAgyChunkText(params.update);
            if (chunk) turn.onTextDelta?.(chunk);
            const line = snippet.push(chunk);
            reportActivity(turn, line || 'Agy · agent_message_chunk');
          }
        });
        turn.onReady?.();
        prompting = true;
        const prompt = rpc.request<{ stopReason?: string; usage?: unknown; tokenUsage?: unknown; error?: unknown }>('session/prompt', {
          sessionId, prompt: [{ type: 'text', text: turn.prompt }],
        });
        interrupt(() => { if (!promptFinished) rpc.notify('session/cancel', { sessionId }); });
        const result = await prompt.catch(error => {
          if (!receivedUpdate) retryLostSession(error);
          throw error;
        });
        prompting = false;
        promptFinished = true;
        const reason = result?.stopReason === 'end_turn' ? 'completed' : result?.stopReason === 'cancelled' ? 'interrupted' : 'failed';
        const finalUsage = (isRecord(result) ? extractAgyUsage(result) : undefined) ?? observedUsage;
        if (finalUsage) turn.onUsage?.(finalUsage);
        return hostTurnResult('Agy', reason, 1, finalUsage,
          reason === 'failed' ? protocolFailure(result?.error) : undefined);
      } finally {
        prompting = false;
        promptFinished = true;
      }
    });
}
