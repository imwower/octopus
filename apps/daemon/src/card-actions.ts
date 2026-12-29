import type { DatabaseSync } from 'node:sqlite';
import { CmdError, type ExecuteRequest, type ExecuteResult } from '@octopus/catalog';
import { z } from 'zod';
import { cardCaller, locateAgent, RESTRICTED_TRIGGERER, roleOf, userCaller } from './address.ts';
import type { ApprovalChange, GrantCommandPolicy, Risk } from './approval.ts';
import { eventApp, type BusEvent } from './events.ts';
import type { Register } from './index.ts';
import { FORBIDDEN_GRANT_WILDCARD_APPS, type Channel, type Store, type User } from './store.ts';

// 外部交互卡片回调的确定性闭环（docs/design.md 第 5.5.3 节）：绑定时锁定动作与参数，回调时不经 LLM 直接执行。
const cmdName = z.string().trim().min(1).max(160);
const lockedArgs = z.record(z.string(), z.json());
const cardAction = z.strictObject({
  decision: z.enum(['approve', 'reject']).optional(),
  cmd: cmdName.optional(),
  args: lockedArgs.optional(),
  followup: z.strictObject({ cmd: cmdName, args: lockedArgs.optional() }).optional(),
  label: z.string().trim().min(1).max(40).optional(),
});
const actionMap = z.record(z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/), cardAction)
  .refine(actions => Object.keys(actions).length >= 1 && Object.keys(actions).length <= 8, '动作须为 1 至 8 项');
export type CardAction = z.output<typeof cardAction>;

export const cardActionBindSchema = z.strictObject({
  source_app: z.string().trim().min(1).max(64),
  card_id: z.string().trim().min(1).max(256),
  channel_id: z.string().trim().min(1).optional(),
  kind: z.enum(['approval', 'command']),
  approval_call_id: z.int().positive().optional(),
  actions: actionMap,
  update_cmd: cmdName.optional(),
  update_base_args: lockedArgs.optional(),
  allowed_users: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  expires_in_sec: z.int().min(60).max(7 * 86400).optional(),
});

const cardStates = ['pending', 'executing', 'succeeded', 'failed', 'expired', 'resolved'] as const;
export type CardState = typeof cardStates[number];
const json = <T extends z.ZodType>(schema: T) => z.string().transform(value => schema.parse(JSON.parse(value)));
const cardRow = z.object({
  id: z.number(), source_app: z.string(), card_id: z.string(), project: z.string(), channel: z.string(),
  kind: z.enum(['approval', 'command']), approval_call_id: z.number().nullable(),
  actions: json(z.record(z.string(), cardAction)), update_cmd: z.string().nullable(), update_base_args: json(lockedArgs),
  allowed_users: json(z.array(z.string())), state: z.enum(cardStates), created_by: z.string(), created_at: z.string(),
  expires_at: z.string().nullable(), actor_id: z.string().nullable(), action_id: z.string().nullable(),
  result_summary: z.string().nullable(), resolved_at: z.string().nullable(),
});
export type CardActionRow = z.output<typeof cardRow>;
type NewCardAction = Omit<CardActionRow, 'id' | 'state' | 'actor_id' | 'action_id' | 'result_summary' | 'resolved_at'>;

export function openCardActions(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_app TEXT NOT NULL, card_id TEXT NOT NULL, project TEXT NOT NULL, channel TEXT NOT NULL,
      kind TEXT NOT NULL, approval_call_id INTEGER, actions TEXT NOT NULL,
      update_cmd TEXT, update_base_args TEXT NOT NULL DEFAULT '{}', allowed_users TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT,
      actor_id TEXT, action_id TEXT, result_summary TEXT, resolved_at TEXT,
      UNIQUE (source_app, card_id)
    );
    CREATE INDEX IF NOT EXISTS card_actions_approval ON card_actions(approval_call_id) WHERE state = 'pending';
  `);
  const insert = db.prepare(`INSERT INTO card_actions (source_app, card_id, project, channel, kind, approval_call_id, actions, update_cmd, update_base_args, allowed_users, created_by, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING *`);
  const byId = db.prepare('SELECT * FROM card_actions WHERE id = ?');
  const byCard = db.prepare('SELECT * FROM card_actions WHERE source_app = ? AND card_id = ?');
  const claim = db.prepare("UPDATE card_actions SET state = 'executing', actor_id = ?, action_id = ? WHERE id = ? AND state = 'pending'");
  const finish = db.prepare("UPDATE card_actions SET state = ?, result_summary = ?, resolved_at = ? WHERE id = ? AND state = 'executing'");
  const settle = db.prepare("UPDATE card_actions SET state = ?, result_summary = ?, resolved_at = ? WHERE id = ? AND state = 'pending'");
  const pendingByApproval = db.prepare("SELECT * FROM card_actions WHERE approval_call_id = ? AND state = 'pending' ORDER BY id");
  const listExecuting = db.prepare("SELECT * FROM card_actions WHERE state = 'executing' ORDER BY id");
  const row = (value: unknown) => cardRow.parse(value);
  return {
    create(input: NewCardAction): CardActionRow {
      const created = insert.get(input.source_app, input.card_id, input.project, input.channel, input.kind, input.approval_call_id,
        JSON.stringify(input.actions), input.update_cmd, JSON.stringify(input.update_base_args), JSON.stringify(input.allowed_users),
        input.created_by, input.created_at, input.expires_at);
      if (!created) throw new CmdError('CONFLICT', '该卡片已绑定动作');
      return row(created);
    },
    get(id: number): CardActionRow | undefined {
      const found = byId.get(id);
      return found ? row(found) : undefined;
    },
    getByCard(sourceApp: string, cardId: string): CardActionRow | undefined {
      const found = byCard.get(sourceApp, cardId);
      return found ? row(found) : undefined;
    },
    // 原子抢占：只有 pending 行能被一个点击转为 executing，重复点击返回 false。
    claim(id: number, actorId: string, actionId: string): boolean {
      return claim.run(actorId, actionId, id).changes === 1;
    },
    finish(id: number, state: 'succeeded' | 'failed', summary: string, at: string): boolean {
      return finish.run(state, summary, at, id).changes === 1;
    },
    // pending 直接进入终态（过期或已在其他入口处理），不经过 executing。
    settle(id: number, state: 'expired' | 'resolved', summary: string, at: string): boolean {
      return settle.run(state, summary, at, id).changes === 1;
    },
    listPendingByApproval(approvalId: number): CardActionRow[] {
      return pendingByApproval.all(approvalId).map(row);
    },
    listExecuting(): CardActionRow[] {
      return listExecuting.all().map(row);
    },
  };
}

type Execute = (request: ExecuteRequest, caller: string) => Promise<ExecuteResult>;
type ExecuteInChannel = (request: ExecuteRequest, project: string, channel: string, cardActionId: number) => Promise<ExecuteResult>;
type ResolveCardTarget = (caller: string, cmd: string, host: string) => { target_id: string } | undefined;
type CommandClass =
  | { kind: 'static'; userAllowed: boolean; ownerOnly: boolean; risk: Risk }
  | { kind: 'dynamic'; readOnly: boolean; risk: Risk };
type CardLog = (level: 'warn' | 'error', message: string, project: string, channel: string) => void;
type Resolved = { row: CardActionRow; state: CardState; summary: string; actor?: User; actionId?: string };

// 凭证、账号、审批、规则等控制面命令不可绑定到卡片；store.ts 与本模块互相引用，在调用时读取集合。
const isSensitiveCmd = (cmd: string) => {
  const prefix = cmd.split('.')[0];
  return FORBIDDEN_GRANT_WILDCARD_APPS.has(prefix) || ['auth', 'session', 'secret', 'card'].includes(prefix);
};
const isCardEvent = (type: string) => type === 'card.action' || type.endsWith('.card.action');

function isCardUpdateCmd(connectorName: string, cmd: string): boolean {
  const prefix = `${connectorName}.`;
  if (!cmd.startsWith(prefix)) return false;
  const op = cmd.slice(prefix.length);
  return op === 'card_update' || op === 'cards_update' || op.endsWith('_card_update') || op.endsWith('_cards_update');
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function buildRefreshArgs(
  schema: Record<string, unknown> | undefined,
  row: CardActionRow,
  state: CardState,
  summary: string,
  actor?: User,
  actionId?: string,
): Record<string, unknown> {
  const props = isObj(schema?.properties) ? schema.properties : undefined;
  const bodySchema = props && isObj(props.body) ? props.body : undefined;
  const base = { ...row.update_base_args };
  delete base.host;
  const statusFields: Record<string, string> = {
    state,
    summary,
    ...(actionId === undefined ? {} : { action_id: actionId }),
    ...(actor ? { actor_name: actor.display_name } : {}),
  };
  const fillTarget = (target: Record<string, unknown>, targetProps: Record<string, unknown> | undefined, allowExtra: boolean) => {
    delete target.out_track_id;
    delete target.card_id;
    const cardDataSchema = targetProps && isObj(targetProps.card_data) ? targetProps.card_data : undefined;
    if (cardDataSchema?.type === 'object') {
      if (targetProps && 'out_track_id' in targetProps) target.out_track_id = row.card_id;
      else target.card_id = row.card_id;
      const baseData = isObj(target.card_data) ? { ...target.card_data } : {};
      target.card_data = { ...baseData, ...statusFields, status: state };
      return;
    }
    if (targetProps && 'out_track_id' in targetProps && !('card_id' in targetProps)) target.out_track_id = row.card_id;
    else if (!targetProps || 'card_id' in targetProps || allowExtra) target.card_id = row.card_id;
    for (const [k, v] of Object.entries(statusFields)) {
      if (!targetProps || k in targetProps || allowExtra) target[k] = v;
    }
  };
  if (bodySchema) {
    const body = isObj(base.body) ? { ...base.body } : {};
    delete base.body;
    const top: Record<string, unknown> = { ...base, host: row.source_app };
    if (props && 'out_track_id' in props) top.out_track_id = row.card_id;
    else if (props && 'card_id' in props) top.card_id = row.card_id;
    fillTarget(body, isObj(bodySchema.properties) ? bodySchema.properties : undefined, bodySchema.additionalProperties !== false);
    top.body = body;
    return top;
  }
  const top: Record<string, unknown> = { ...base, host: row.source_app };
  fillTarget(top, props, schema?.additionalProperties !== false);
  return top;
}

export function createCardActions({ store, now, canSee, resolvedEvent, resolveTarget, checkMemberAction }: {
  store: Store;
  now: () => Date;
  canSee: (caller: string, channel: Channel) => boolean;
  // 写入 card.action_resolved 系统事件并在提交后推送频道通知。
  resolvedEvent: (channel: string, body: string, payload: Record<string, string | number | boolean | null>, triggeredBy: string | null) => void;
  resolveTarget?: ResolveCardTarget;
  checkMemberAction?: (opts: {
    risk: Risk;
    project: string;
    channel: string;
    cmd: string;
    targetKey: string | null;
    actorId: string;
    nowIso: string;
    commandPolicy?: GrantCommandPolicy;
  }) => boolean;
}) {
  let execute: Execute | undefined;
  let executeInChannel: ExecuteInChannel | undefined;
  let classifyCommand: (name: string) => CommandClass | undefined = () => undefined;
  let isOwnerTurn: (caller: string) => boolean = () => false;
  let commandPolicy: GrantCommandPolicy | undefined;
  let log: CardLog = () => {};

  function failureCode(outcome: ExecuteResult) {
    return 'error' in outcome ? outcome.error.code : undefined;
  }

  // 卡片刷新是尽力而为：失败只记脱敏 ERROR 日志，不回滚已落库的结果。
  async function refresh({ row, state, summary, actor, actionId }: Resolved) {
    if (!row.update_cmd || !executeInChannel) return;
    const schema = store.getConnectorCmd(row.update_cmd)?.input_schema;
    const args = buildRefreshArgs(schema, row, state, summary, actor, actionId);
    try {
      const code = failureCode(await executeInChannel({ name: row.update_cmd, arguments: args }, row.project, row.channel, row.id));
      if (code) log('error', `卡片刷新失败：card_action=${row.id} cmd=${row.update_cmd} code=${code}`, row.project, row.channel);
    } catch (e) {
      log('error', `卡片刷新失败：card_action=${row.id} cmd=${row.update_cmd} ${e instanceof Error ? e.name : 'Error'}`, row.project, row.channel);
    }
  }

  // 审批变更可能在外层事务内通知，刷新推迟到当前同步代码（含事务提交）之后再发起。
  function scheduleRefresh(resolved: Resolved) {
    queueMicrotask(() => { void refresh(resolved); });
  }

  function announce(resolved: Resolved) {
    const { row, state, summary, actor, actionId } = resolved;
    resolvedEvent(row.channel, `卡片动作${state === 'succeeded' ? '已完成' : state === 'expired' ? '已过期' : '失败'}：${summary}`, {
      card_action_id: row.id, source_app: row.source_app, card_id: row.card_id, kind: row.kind,
      action_id: actionId ?? null, state, summary,
      approval_call_id: row.approval_call_id,
    }, actor?.id ?? null);
  }

  async function outcomeOf(exec: Execute, row: CardActionRow, action: CardAction, actor: User): Promise<{ state: 'succeeded' | 'failed'; summary: string }> {
    const caller = userCaller(actor.account);
    if (row.kind === 'approval') {
      const code = failureCode(await exec({ name: 'approval.decide', arguments: { id: row.approval_call_id, decision: action.decision === 'approve' ? 'once' : 'reject' } }, caller));
      return code ? { state: 'failed', summary: `审批处理失败（${code}）` }
        : { state: 'succeeded', summary: `${actor.display_name} ${action.decision === 'approve' ? '已同意' : '已拒绝'}` };
    }
    const runStep = (cmd: string, args: Record<string, unknown>) =>
      classifyCommand(cmd)?.kind === 'dynamic' && executeInChannel
        ? executeInChannel({ name: cmd, arguments: args }, row.project, row.channel, row.id)
        : exec({ name: cmd, arguments: args }, caller);
    // 绑定时已校验命令卡动作必有 cmd。
    const cmd = action.cmd ?? '';
    const first = failureCode(await runStep(cmd, action.args ?? {}));
    if (first) return { state: 'failed', summary: `${cmd} 执行失败（${first}）` };
    const { followup } = action;
    // 后续步骤失败直接进入终态 failed，不回到 pending，避免重复执行首个命令。
    const second = followup ? failureCode(await runStep(followup.cmd, followup.args ?? {})) : undefined;
    if (followup && second) return { state: 'failed', summary: `${cmd} 已执行，${followup.cmd} 执行失败（${second}）` };
    return { state: 'succeeded', summary: `${actor.display_name} 已执行 ${action.label ?? cmd}` };
  }

  async function run(exec: Execute, row: CardActionRow, actionId: string, action: CardAction, actor: User) {
    const { state, summary } = await outcomeOf(exec, row, action, actor);
    const at = now().toISOString();
    store.cardActions.finish(row.id, state, summary, at);
    if (state === 'failed') log('error', `卡片动作执行失败：card_action=${row.id} kind=${row.kind} action=${actionId}`, row.project, row.channel);
    const resolved: Resolved = { row, state, summary, actor, actionId };
    scheduleRefresh(resolved);
    announce(resolved);
  }

  return {
    // 匹配到已绑定卡片的回调事件返回卡片行；调用方据此跳过常规事件分发。
    match(app: string, event: BusEvent): CardActionRow | undefined {
      if (!isCardEvent(event.type)) return undefined;
      const ref = typeof event.payload.out_track_id === 'string' ? event.payload.out_track_id
        : typeof event.payload.card_id === 'string' ? event.payload.card_id : undefined;
      return ref === undefined ? undefined : store.cardActions.getByCard(app, ref);
    },

    // 在事件事务提交后调用：校验频道/应用启用态 → 点击人 → 成员命令授权 → 过期 → 原子抢占 → 执行。
    handle(row: CardActionRow, event: BusEvent) {
      if (row.state !== 'pending') return;
      const ch = store.getChannel(row.channel);
      const source = eventApp(store, row.source_app);
      if (!ch || ch.project !== row.project || ch.archived_at !== null || !source || store.appStates(row.project, row.channel).get(row.source_app) !== true) {
        log('warn', `卡片点击被忽略：card_action=${row.id} 频道已归档或来源应用已停用`, row.project, row.channel);
        return;
      }
      const actionId = typeof event.payload.action_id === 'string' && Object.hasOwn(row.actions, event.payload.action_id) ? event.payload.action_id : undefined;
      const actor = event.triggered_by && event.triggered_by !== RESTRICTED_TRIGGERER ? store.getUser(event.triggered_by) : undefined;
      const permitted = actor?.status === 'active'
        && (row.allowed_users.length ? row.allowed_users.includes(actor.id) : actor.role === 'owner')
        && (row.kind !== 'approval' || actor.role === 'owner')
        && (actor.role === 'owner' || store.canUserReadChannel(userCaller(actor.account), row.channel));
      if (actionId === undefined || !actor || !permitted) {
        log('warn', `卡片点击被忽略：card_action=${row.id} ${actionId === undefined ? '未知动作' : !actor ? '点击人未映射' : '点击人无权限'}`, row.project, row.channel);
        return;
      }
      const action = row.actions[actionId];
      const exec = execute;
      if (!exec) {
        log('error', `卡片动作执行器未注册：card_action=${row.id}`, row.project, row.channel);
        return;
      }
      const at = now().toISOString();
      if (row.kind === 'command' && actor.role !== 'owner') {
        const steps = [
          { cmd: action.cmd ?? '', args: action.args ?? {} },
          ...(action.followup ? [{ cmd: action.followup.cmd, args: action.followup.args ?? {} }] : []),
        ];
        const cardAddr = cardCaller(row.id, row.project, row.channel);
        for (const step of steps) {
          const info = classifyCommand(step.cmd);
          if (!info || (info.kind === 'static' && (!info.userAllowed || info.ownerOnly))) {
            log('warn', `卡片点击被拒绝：card_action=${row.id} 命令不可执行`, row.project, row.channel);
            return;
          }
          const host = typeof step.args.host === 'string' ? step.args.host : '';
          let targetKey: string | null = host || null;
          if (resolveTarget) {
            try {
              const resolved = resolveTarget(cardAddr, step.cmd, host);
              targetKey = resolved?.target_id ?? (host || null);
            } catch {
              log('warn', `卡片点击被拒绝：card_action=${row.id} 目标应用不可用`, row.project, row.channel);
              return;
            }
          } else if (info.kind === 'dynamic' && host) {
            targetKey = `app:${host}`;
          }
          const allowedByPolicy = checkMemberAction
            ? checkMemberAction({
              risk: info.risk,
              project: row.project,
              channel: row.channel,
              cmd: step.cmd,
              targetKey,
              actorId: actor.id,
              nowIso: at,
              commandPolicy,
            })
            : false;
          if (!allowedByPolicy) {
            log('warn', `卡片点击被拒绝：card_action=${row.id} 成员缺少动作授权`, row.project, row.channel);
            return;
          }
        }
      }
      if (row.expires_at !== null && row.expires_at <= at) {
        const summary = '卡片已过期';
        if (store.cardActions.settle(row.id, 'expired', summary, at)) {
          const resolved: Resolved = { row, state: 'expired', summary, actor, actionId };
          scheduleRefresh(resolved);
          announce(resolved);
        }
        return;
      }
      if (!store.cardActions.claim(row.id, actor.id, actionId)) return;
      run(exec, row, actionId, action, actor).catch(e => {
        const summary = '执行异常';
        store.cardActions.finish(row.id, 'failed', summary, now().toISOString());
        log('error', `卡片动作执行异常：card_action=${row.id} ${e instanceof Error ? e.name : 'Error'}`, row.project, row.channel);
        const resolved: Resolved = { row, state: 'failed', summary, actor, actionId };
        scheduleRefresh(resolved);
        try {
          announce(resolved);
        } catch (err) {
          log('error', `卡片结果通知异常：card_action=${row.id} ${err instanceof Error ? err.name : 'Error'}`, row.project, row.channel);
        }
      });
    },

    // 服务重启后回收遗留的 executing 卡片：绝不回退为 pending（避免重复触发外部写操作），统一转为 failed 并通知频道。
    recoverStaleExecuting() {
      const stale = store.cardActions.listExecuting();
      if (!stale.length) return 0;
      const at = now().toISOString();
      const summary = '服务重启中断，执行结果需人工核对';
      let recovered = 0;
      for (const row of stale) {
        if (!store.cardActions.finish(row.id, 'failed', summary, at)) continue;
        recovered++;
        log('error', `启动恢复中断卡片：card_action=${row.id} kind=${row.kind}`, row.project, row.channel);
        const actor = row.actor_id ? store.getUser(row.actor_id) : undefined;
        const resolved: Resolved = {
          row: { ...row, state: 'failed', result_summary: summary, resolved_at: at },
          state: 'failed',
          summary,
          actor,
          actionId: row.action_id ?? undefined,
        };
        scheduleRefresh(resolved);
        try {
          announce(resolved);
        } catch (e) {
          log('error', `启动恢复卡片通知失败：card_action=${row.id} ${e instanceof Error ? e.name : 'Error'}`, row.project, row.channel);
        }
      }
      return recovered;
    },

    // 网页端处理或确认过期后，同一审批的待点卡片转为终态并刷新，避免外部卡片留着可点的旧按钮。
    syncApproval(change: ApprovalChange) {
      if (change.state === 'waiting') return;
      const summary = change.state === 'rejected' ? '已在其他入口拒绝' : change.state === 'expired' ? '审批已过期' : '已在其他入口同意';
      const state = change.state === 'expired' ? 'expired' : 'resolved';
      const at = now().toISOString();
      for (const row of store.cardActions.listPendingByApproval(change.id)) {
        if (store.cardActions.settle(row.id, state, summary, at)) scheduleRefresh({ row, state, summary });
      }
    },

    register(add: Register, deps: {
      execute: Execute;
      executeInChannel: ExecuteInChannel;
      classifyCommand: (name: string) => CommandClass | undefined;
      isOwnerTurn: (caller: string) => boolean;
      commandPolicy?: GrantCommandPolicy;
      log?: CardLog;
    }) {
      execute = deps.execute;
      executeInChannel = deps.executeInChannel;
      classifyCommand = deps.classifyCommand;
      isOwnerTurn = deps.isOwnerTurn;
      commandPolicy = deps.commandPolicy;
      if (deps.log) log = deps.log;
      add({
        name: 'card.action_bind',
        description: '为外部交互卡片绑定确定性动作：点击回调不经 Agent，由系统按绑定以点击人身份执行审批或白名单命令并刷新卡片。\nkind=approval 时每个动作给 decision（approve/reject）并填 approval_call_id；kind=command 时每个动作给 cmd 与锁定的 args，可选 followup。allowed_users 为空时仅管理员可点。',
        roles: ['main', 'worker', 'user'], risk: 'internal',
        schema: cardActionBindSchema,
        execute(input, { caller }) {
          const agent = roleOf(caller) === 'user' ? undefined : locateAgent(store, caller);
          const channelId = input.channel_id ?? (agent?.role === 'worker' || agent?.role === 'main' ? agent.channel : undefined);
          const channel = channelId === undefined ? undefined : store.getChannel(channelId);
          if (!channel || channel.archived_at !== null || !canSee(caller, channel)) throw new CmdError('NOT_FOUND', '频道不存在或无权访问');
          const source = eventApp(store, input.source_app);
          if (!source || store.appStates(channel.project, channel.id).get(input.source_app) !== true) {
            throw new CmdError('INVALID_ARGUMENTS', `来源应用未启用事件回调或未在当前频道开启：${input.source_app}`);
          }
          const binderIsOwner = roleOf(caller) === 'user' ? store.isOwner(caller) : isOwnerTurn(caller);
          const bindCardAddr = cardCaller(0, channel.project, channel.id);
          for (const [id, action] of Object.entries(input.actions)) {
            if (input.kind === 'approval') {
              if (!action.decision || action.cmd || action.args || action.followup) throw new CmdError('INVALID_ARGUMENTS', `审批卡动作只能指定 decision：${id}`);
              continue;
            }
            if (!action.cmd || action.decision) throw new CmdError('INVALID_ARGUMENTS', `命令卡动作须指定 cmd：${id}`);
            const steps = [
              { cmd: action.cmd, args: action.args ?? {} },
              ...(action.followup ? [{ cmd: action.followup.cmd, args: action.followup.args ?? {} }] : []),
            ];
            for (const step of steps) {
              if (isSensitiveCmd(step.cmd)) throw new CmdError('FORBIDDEN', `命令不可绑定到卡片：${step.cmd}`);
              const info = classifyCommand(step.cmd);
              if (!info) throw new CmdError('FORBIDDEN', `命令不可绑定到卡片：${step.cmd}`);
              if (info.kind === 'static' && (!info.userAllowed || info.ownerOnly)) {
                throw new CmdError('FORBIDDEN', `命令不可绑定到卡片：${step.cmd}`);
              }
              if (info.kind === 'dynamic') {
                if (!binderIsOwner) throw new CmdError('FORBIDDEN', `非管理员不可绑定外部扩展命令到卡片：${step.cmd}`);
                const host = typeof step.args.host === 'string' ? step.args.host : '';
                if (resolveTarget) {
                  resolveTarget(bindCardAddr, step.cmd, host);
                } else {
                  const targetApp = host ? store.getApp(host) : undefined;
                  if (!targetApp || !targetApp.enabled || store.appStates(channel.project, channel.id).get(host) !== true) {
                    throw new CmdError('CMD_DISABLED', `目标应用未在当前频道启用：${host || step.cmd}`);
                  }
                }
              }
            }
          }
          if (input.update_cmd) {
            if (
              isSensitiveCmd(input.update_cmd)
              || !isCardUpdateCmd(source.connector.name, input.update_cmd)
              || classifyCommand(input.update_cmd)?.kind !== 'dynamic'
            ) {
              throw new CmdError('FORBIDDEN', `命令不可用于刷新卡片：${input.update_cmd}`);
            }
            if (input.update_base_args && 'host' in input.update_base_args && input.update_base_args.host !== input.source_app) {
              throw new CmdError('FORBIDDEN', '卡片刷新目标须与来源应用一致');
            }
          }
          if (input.kind === 'approval') {
            const approval = input.approval_call_id === undefined ? undefined : store.get(input.approval_call_id);
            if (!approval || approval.kind !== 'call' || approval.state !== 'waiting' || approval.authorization !== null || approval.channel !== channel.id) {
              throw new CmdError('INVALID_ARGUMENTS', '本频道没有这条等待确认的请求');
            }
          } else if (input.approval_call_id !== undefined) {
            throw new CmdError('INVALID_ARGUMENTS', '命令卡不能指定 approval_call_id');
          }
          const allowed = (input.allowed_users ?? []).map(ref => {
            const user = store.getUser(ref) ?? store.getUserByAccount(ref);
            if (!user || user.status !== 'active') throw new CmdError('INVALID_ARGUMENTS', `用户不存在或已停用：${ref}`);
            if (input.kind === 'approval' && user.role !== 'owner') {
              throw new CmdError('INVALID_ARGUMENTS', `审批卡仅允许管理员操作：${ref}`);
            }
            return user.id;
          });
          const created = now();
          const row = store.cardActions.create({
            source_app: input.source_app, card_id: input.card_id, project: channel.project, channel: channel.id,
            kind: input.kind, approval_call_id: input.approval_call_id ?? null, actions: input.actions,
            update_cmd: input.update_cmd ?? null, update_base_args: input.update_base_args ?? {},
            allowed_users: [...new Set(allowed)], created_by: caller, created_at: created.toISOString(),
            expires_at: input.expires_in_sec === undefined ? null : new Date(created.getTime() + input.expires_in_sec * 1000).toISOString(),
          });
          return { id: row.id, state: row.state, expires_at: row.expires_at };
        },
      });
    },
  };
}
