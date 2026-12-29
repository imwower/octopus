// 各 runtime（Claude Code、Codex、agy）与调度器之间的共用约定。见 docs/design.md 第 8.2 节。
import type { Effort } from './agent-config.ts';
import type { Agent } from './address.ts';

export type HostRuntime = 'claude' | 'codex' | 'agy';
export type Runtime = HostRuntime | 'openai';

export function isPositiveUsage(usage: Record<string, unknown> | null | undefined): usage is Record<string, unknown> {
  if (!usage) return false;
  return Object.values(usage).some(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

// code 为 null 表示这一轮没有起来。
export interface TurnExit {
  code: number | null;
  stdout: string;
  stderr: string;
}

// 运行一轮要的全部输入。
export interface TurnCapabilities {
  web_search?: boolean;
  image_generation?: boolean;
}

export interface TurnRequest {
  agent: Pick<Agent, 'name' | 'channel'>;
  provider_id: string;
  session_id: string;
  model: string;
  effort?: Effort;
  disableBuiltinTools?: boolean;
  capabilities?: TurnCapabilities;
  signal?: AbortSignal;
  onReady?: () => void;
  onOutput?: (line: string) => void;
  onTextDelta?: (delta: string) => void;
  onToolBoundary?: () => void;
  onUsage?: (usage: Record<string, unknown>) => void;
  system: string;
  url: string;
  token: string;
  prompt: string;
  // 立即作废本轮令牌，可重复调用：收尾（如 agy 的 session/close）之前要先作废的 runtime 用，其余由运行器在这一轮结束时作废。
  revoke?: () => void;
}

// 各 CLI 的会话（外部 id）归哪个 Agent：记在 daemon 的库里。
export interface ProviderSessionMap {
  get(agentId: string, providerId: string): { session_id: string; external_id: string } | null;
  set(agentId: string, providerId: string, sessionId: string, externalId: string): void;
  listByAgent(agentId: string): Array<{ provider_id: string; session_id: string; external_id: string }>;
  delete(agentId: string, providerId?: string): void;
}

// 库里的实现另有按 Agent、按提供商整批删除。
export interface ProviderSessions extends ProviderSessionMap {
  deleteByAgent(agentId: string): void;
  deleteByProvider(providerId: string): void;
}

// id 为 <名称>.<频道 id>。
export interface RunnerContainers {
  start(turn: TurnRequest): Promise<TurnExit>;
  // 结束该 Agent 正在跑的一轮并清理宿主进程，返回时 start 已经返回。
  kill(id: string): Promise<void>;
  // 删掉这个 Agent 的工作目录和会话。
  removeVolume(id: string): Promise<void>;
  // 启动时准备运行器；支持温热进程的运行器也回收过期进程。
  sweep(): Promise<void>;
  evictIdle?(id: string): Promise<void>;
  stop?(): Promise<void>;
}
