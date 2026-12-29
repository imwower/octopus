// 地址与角色。Agent 地址为 <名称>.<频道>.<host>：名称 main 为频道固定的主 Agent，其余（不含历史保留名 chat）都是 worker。
// 界面的调用者不是地址，而是 user:<账号>，所以不会与 Agent 地址或 <名称>.<host> 形式的目标重名。见 docs/design.md 第 3、7 节。
import type { Store } from './store.ts';

export type AgentRole = 'main' | 'worker';
export type Role = AgentRole | 'user';

export interface AgentAddress { address: string; name: string; channel: string; host: string; role: AgentRole }
export interface Agent extends AgentAddress { project: string }

// 第一版只有本机。
export const LOCAL = 'local';
// 多用户混批降权哨兵：永远不匹配任何 owner 或用户/频道授权规则（fail-closed）。
export const RESTRICTED_TRIGGERER = '__restricted__';
const ADDRESS = /^([a-z][a-z0-9_-]*)\.([a-z0-9][a-z0-9_-]*)\.([a-z][a-z0-9-]*)$/;

export function parseAgent(address: string): AgentAddress | undefined {
  const match = ADDRESS.exec(address);
  if (!match) return undefined;
  const [, name, channel, host] = match;
  if (name === 'chat') return undefined;
  return { address, name, channel, host, role: name === 'main' ? 'main' : 'worker' };
}

export function agentAddress(name: string, channel: string, host = LOCAL) {
  return `${name}.${channel}.${host}`;
}

export function resolveTurnActor(store: Pick<Store, 'getUser' | 'getUserByAccount'>, triggeredBy: string | null | undefined): {
  isOwner: boolean;
  actor?: ReturnType<Store['getUser']>;
} {
  if (triggeredBy === null || triggeredBy === undefined || triggeredBy === '') {
    return { isOwner: true };
  }
  const actor = triggeredBy === RESTRICTED_TRIGGERER
    ? undefined
    : (store.getUser(triggeredBy) ?? store.getUserByAccount(triggeredBy));
  const isOwner = actor !== undefined && actor.status === 'active' && actor.role === 'owner';
  return { isOwner, actor };
}

export function userCaller(account: string) {
  return `user:${account}`;
}

export function userAccountOf(caller: string): string | undefined {
  if (!caller.startsWith('user:')) return undefined;
  const account = caller.slice(5);
  return account.length > 0 ? account : undefined;
}

export function rowTriggerer(row: { triggered_by?: string | null; origin?: string | null; from: string }): string | null {
  if (row.triggered_by) return row.triggered_by;
  if (row.origin === 'user') return userAccountOf(row.from) ?? null;
  return null;
}

export function roleOf(caller: string): Role | undefined {
  if (caller.startsWith('user:')) return 'user';
  return parseAgent(caller)?.role;
}

// 写进消息的来源类别：只由可信的 caller 推出，不接受参数。daemon 与卡片动作是系统；认不出的 caller 不记。
export function originOf(caller: string): Role | 'system' | 'canvas' | undefined {
  if (caller === 'daemon' || parseCard(caller)) return 'system';
  if (parseCanvas(caller)) return 'canvas';
  return roleOf(caller);
}

// 沙盒画布受控直调（第 5.8.4 节）：独立来源 origin='canvas'，强制绑定画布所属项目与频道，不复用 user。
export function canvasCaller(canvasId: string, project: string, channel: string) {
  return `canvas:${canvasId}@${project}/${channel}`;
}

export function parseCanvas(caller: string): { canvasId: string; project: string; channel: string } | undefined {
  const match = /^canvas:([^@]+)@([^/]+)\/(.+)$/.exec(caller);
  return match ? { canvasId: match[1], project: match[2], channel: match[3] } : undefined;
}

// 外部交互卡片确定性动作调用者：绑定卡片所属项目与频道，供扩展程序命令按频道边界解析应用与开关。
export function cardCaller(cardActionId: number, project: string, channel: string) {
  return `card:${cardActionId}@${project}/${channel}`;
}

export function parseCard(caller: string): { cardActionId: number; project: string; channel: string } | undefined {
  const match = /^card:(\d+)@([^/]+)\/(.+)$/.exec(caller);
  return match ? { cardActionId: Number(match[1]), project: match[2], channel: match[3] } : undefined;
}

// 地址合法、host 是本机且频道存在才是 Agent。
export function locateAgent(store: Store, address: string): Agent | undefined {
  const parsed = parseAgent(address);
  if (!parsed || parsed.host !== LOCAL) return undefined;
  const channel = store.getChannel(parsed.channel);
  return channel && { ...parsed, project: channel.project };
}

export function agentOf(store: Store, caller: string): Agent {
  const agent = locateAgent(store, caller);
  if (!agent) throw new Error('调用者不是已有频道里的 Agent');
  return agent;
}

// user 不属于某个项目，能看到全部频道。
export function callerOf(store: Store, caller: string): Agent | 'user' {
  return roleOf(caller) === 'user' ? 'user' : agentOf(store, caller);
}

// 频道面向用户交付脱敏：剥离内部 Agent 地址、desktop 容器 ID 与内部 page_id。
export function sanitizeChannelBody(raw: string): string {
  return raw
    .replace(/\b(?:w\d+|main|chat)\.[^.\s,;:)"'\]>}]+\.local\b/g, '')
    .replace(/\boctopus-desktop-[a-z0-9_.-]+\b/gi, '')
    .replace(/\b(?:desktop_id|container_id)\s*[:=]\s*[a-zA-Z0-9_.:-]+\b/gi, '')
    .replace(/\b(?:desktop\s*(?:[:=]\s*)?)?w\d+\.ch\d+\b/gi, '')
    .replace(/\bpage_id\s*[:=]\s*[a-zA-Z0-9_.:-]+\b/gi, '')
    .replace(/\bpage[-_][a-zA-Z0-9_-]{4,}\b/g, '')
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim();
}
