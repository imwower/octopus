// worker.spawn/update/stop：main 派生 worker，user 和本频道 main 修改或停止它。见 docs/design.md 第 8.2 节。
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentAddress, agentOf, callerOf, locateAgent, parseAgent, userAccountOf } from './address.ts';
import { isQuotaCooling, type ProviderRepository } from './ai-provider.ts';
import type { AgentModels } from './agent-models.ts';
import type { AgentConfig } from './agent-config.ts';
import type { Browser } from './browser.ts';
import { desktopId, type Desktops } from './desktop.ts';
import { agentId } from './host-cli.ts';
import type { Daemon, Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import type { Apps } from './apps.ts';
import { MAX_SLEEP_MINUTES } from './runner.ts';
import type { Shell } from './shell.ts';
import type { AgentChange, AgentRecord, Store } from './store.ts';

// daemon 自己的授予前缀；程序名另由 apps 给出（按程序名授予，第 7 节）。
export const GRANTS = ['shell', 'browser', 'fs', 'node', 'fetch'] as const;
const text = z.string().trim().min(1);

export interface WorkerOptions {
  store: Store;
  mailbox: Pick<Mailbox, 'systemEvent' | 'publish' | 'dropApprovals'> & Partial<Pick<Mailbox, 'send' | 'expireWhere' | 'admits'>>;
  providers: Pick<ProviderRepository, 'list'>;
  models: Pick<AgentModels, 'available'>;
  config: Pick<AgentConfig, 'workerModels'>;
  desktops: Pick<Desktops, 'list' | 'remove' | 'removeWorkspace'> & Partial<Pick<Desktops, 'ensure'>>;
  shell: Pick<Shell, 'end'>;
  browser: Pick<Browser, 'closeFor'>;
  daemon: Pick<Daemon, 'agents' | 'settled'>;
  // 程序名前缀和目标的授予（第 7 节）；不传时只能授予 daemon 的前缀，不能授予目标。
  apps?: Pick<Apps, 'grantable' | 'targetIds'>;
  // 结束正在跑的一轮、清理宿主机工作目录：由运行器提供。
  turns?: {
    kill(address: string): Promise<void>;
    removeVolume(address: string): Promise<void>;
    changed?(address: string): void;
    wake?(address: string): void;
    sleep?(caller: string, minutes: number): { until: string };
    settleOutbox?(caller: string, sentId: number): void;
  };
  maxRunning?: number;
  // 比 browser.* 的上限 180 秒长
  settleMs?: number;
  now?: () => Date;
}

// 登记一个 Agent。session_id 在这里定下来，之后每一轮都续接它。
export function enlistAgent(store: Store, address: string, { grants = [], targets = [], model = null, now = new Date() }: { grants?: string[]; targets?: string[]; model?: string | null; now?: Date } = {}): AgentRecord {
  const parsed = parseAgent(address);
  if (!parsed) throw new Error(`Agent 地址不合法：${address}`);
  const record = {
    address, channel: parsed.channel, role: parsed.role, session_id: randomUUID(), model, grants, targets,
    failures: 0, retries: 0, unhandled_count: 0, paused_report: null, pause_code: null, pause_message: null, created_at: now.toISOString(), stopped_at: null, sweep_failed_at: null, sweep_failed_reason: null, emergency_locked: false,
  };
  store.addAgent(record);
  return record;
}

// 在途的调用在有副作用的步骤之前再查一次调用资格（第 8.2 节）：发起它的那一轮令牌已作废或 worker 已停止，就不执行。
export function ensureActive(store: Store, caller: string, signal: AbortSignal | undefined) {
  if (signal?.aborted || store.getAgent(caller)?.stopped_at) throw new Error('这次调用已失效，没有执行');
}

export function registerWorkerCmds(add: Register, { store, mailbox, models, providers, config, desktops, shell, browser, daemon, apps, turns, maxRunning = 5, settleMs = 200_000, now = () => new Date() }: WorkerOptions) {
  const prewarming = new Map<string, Promise<void>>();
  function availableWorkerModels(refs: string[]) {
    const known = new Map(models.available().map(model => [model.ref, model]));
    return refs.flatMap(ref => known.get(ref) ?? []);
  }
  function coolingProviders() {
    const at = now().getTime();
    return new Map(providers.list().flatMap(provider => provider.quota_reset_at && isQuotaCooling(provider, at)
      ? [[provider.id, provider.quota_reset_at] as const] : []));
  }
  function describeWorkerModels(caller: string) {
    const agent = locateAgent(store, caller);
    const cooling = coolingProviders();
    const list = agent === undefined ? [] : availableWorkerModels(config.workerModels(agent.project, agent.channel)).filter(candidate => !cooling.has(candidate.provider.id));
    return { models: list, default_model: list.length === 1 ? list[0].ref : null };
  }
  function validateGrants(grants: string[]) {
    if (grants.includes('*') && grants.length > 1) throw new CmdError('INVALID_ARGUMENTS', 'grants 用 * 时不能再列具体名字');
    const allowed: string[] = [...GRANTS, ...(apps?.grantable() ?? [])];
    const unknown = grants.filter(g => g !== '*' && !allowed.includes(g));
    if (unknown.length) throw new CmdError('INVALID_ARGUMENTS', `不能授予：${unknown.join('、')}；可授予：*、${allowed.join('、')}`);
  }
  function resolveTargets(scopeCaller: string, targets: string[]) {
    if (targets.includes('*') && targets.length > 1) throw new CmdError('INVALID_ARGUMENTS', 'targets 用 * 时不能再列具体名字');
    // * 原样存，执行时按 main 当时的可见范围算（第 7 节）；具体名字存成记录 ID。
    const everyTarget = targets[0] === '*';
    if (!everyTarget && targets.length && !apps) throw new CmdError('INVALID_ARGUMENTS', `目标不存在：${targets.join('、')}`);
    return everyTarget ? ['*'] : targets.length && apps ? apps.targetIds(scopeCaller, targets) : [];
  }
  function resolveWorkerModel(project: string, channel: string, model: string | undefined) {
    // 可用模型（第 8.2 节）：只有一个时可以不填，多个时必须填，填了必须在里面。
    const configured = config.workerModels(project, channel);
    if (!configured.length) throw new Error('没有配置 worker 的可用模型，请在角色配置中设置');
    const candidates = availableWorkerModels(configured);
    if (!candidates.length) throw new CmdError('INVALID_ARGUMENTS', '没有可用的 worker 模型，请在角色配置中换选或重新启用模型');
    const cooling = coolingProviders();
    const list = candidates.filter(candidate => !cooling.has(candidate.provider.id)).map(candidate => candidate.ref);
    const requested = candidates.find(candidate => candidate.ref === model);
    const reset = requested && cooling.get(requested.provider.id);
    if (requested && reset) throw new CmdError('INVALID_ARGUMENTS', `提供商 ${requested.provider.name} 额度受限，预计 ${reset} 恢复；当前可选：${list.join('、') || '无'}`);
    if (model === undefined && !list.length) {
      const earliest = Math.min(...candidates.map(candidate => Date.parse(cooling.get(candidate.provider.id) ?? '')));
      throw new CmdError('INVALID_ARGUMENTS', `所有候选模型均处于额度冷却期，最早 ${new Date(earliest).toISOString()} 恢复`);
    }
    if (model === undefined && list.length > 1) throw new CmdError('INVALID_ARGUMENTS', `请指定模型；可选：${list.join('、')}`);
    const ref = model ?? list[0];
    if (!list.includes(ref)) throw new CmdError('INVALID_ARGUMENTS', `这个模型不在 worker 的可用模型里：${ref}；可选：${list.join('、')}`);
    return ref;
  }
  function requireWorker(caller: string, address: string, actionLabel: string) {
    const me = callerOf(store, caller);
    const worker = locateAgent(store, address);
    const existing = store.getAgent(address);
    if (!worker || worker.role !== 'worker' || !existing || (me !== 'user' && me.project !== worker.project)) {
      throw new CmdError('INVALID_ARGUMENTS', `worker 不存在：${address}`);
    }
    if (me === 'user' && !store.canUserReadChannel(caller, worker.channel)) {
      throw new CmdError('INVALID_ARGUMENTS', `worker 不存在：${address}`);
    }
    if (me !== 'user' && me.channel !== worker.channel) {
      throw new CmdError('FORBIDDEN', `只能${actionLabel}本频道的 worker`);
    }
    return { me, worker, existing };
  }
  function prewarmDesktop(address: string, grants: string[]) {
    // 仅授予 *、shell 或 fs 时后台异步预热 desktop，避免纯 browser worker 创建多余容器。
    const needsDesktop = grants.some(g => g === '*' || g === 'shell' || g === 'fs');
    if (!needsDesktop || !desktops.ensure || prewarming.has(address)) return;
    const ensure = desktops.ensure.bind(desktops);
    const workerAgent = locateAgent(store, address);
    if (!workerAgent) return;
    const id = desktopId(workerAgent);
    const task = Promise.resolve().then(async () => {
      const current = store.getAgent(address);
      if (!current || current.stopped_at !== null) return;
      try {
        const desktop = await ensure(workerAgent);
        if (store.getAgent(address)?.stopped_at !== null) {
          await desktops.remove(desktop.id).catch(() => {});
        }
      } catch {
        if (store.getAgent(address)?.stopped_at !== null) {
          await desktops.removeWorkspace(id).catch(() => {});
        }
      }
    }).finally(() => {
      if (prewarming.get(address) === task) prewarming.delete(address);
    });
    prewarming.set(address, task);
  }
  add({
    name: 'worker.spawn',
    description: `派生一个 worker，返回它的地址、模型、授予的 cmd 前缀和目标；可附带 task 直接发首条任务（返回 message_id、chain_id），并可选 sleep_minutes 在同一次调用中挂起 main 等待。\ngrants 列出授予的 cmd 前缀（${GRANTS.join('、')}，以及程序名），可以为空。targets 列出授予的目标名（见 target.list），要凭证的程序命令只能在这些目标上用。\n默认 grants 和 targets 都填 ["*"]：grants 为 * 是全部前缀，targets 为 * 是你能看到的全部目标（按 worker 每次调用时你能看到的算）；任务要求收窄时再列具体名字，* 不能和名字混写。影响外部或不可逆的 cmd 照常确认。\nmodel 从 worker 的可用模型里选：describe 的 models 列出它们（模型引用 ref、提供商 provider 的 id/name 以及已启用的 capabilities，如 web_search、image_generation）；只有一个时可以不填（describe 的 default_model），有多个时必须填并按任务所需能力选型。同一频道运行中的 worker 不超过 ${maxRunning} 个。`,
    schema: z.strictObject({
      grants: z.array(text),
      targets: z.array(text).optional(),
      model: text.optional(),
      task: z.strictObject({
        body: text,
        chain_id: text.optional(),
        reply_to: z.int().positive().optional(),
      }).optional(),
      sleep_minutes: z.int().min(1).max(MAX_SLEEP_MINUTES).optional(),
    }),
    roles: ['main'], risk: 'internal',
    details: describeWorkerModels,
    execute({ grants, targets = [], model, task, sleep_minutes }, { caller, request_id }) {
      validateGrants(grants);
      const ids = resolveTargets(caller, targets);
      const me = agentOf(store, caller);
      if (sleep_minutes !== undefined && !store.openTurn(caller)) throw new CmdError('FORBIDDEN', '只能在运行中的一轮里 sleep');
      if (task !== undefined && !mailbox.send) throw new CmdError('EXECUTION_FAILED', '信箱发送能力未就绪');
      const ref = resolveWorkerModel(me.project, me.channel, model);
      const spawned = store.transaction(() => {
        const workers = store.listAgents(me.channel).filter(a => a.role === 'worker');
        if (workers.filter(a => a.stopped_at === null).length >= maxRunning) throw new CmdError('FORBIDDEN', `本频道运行中的 worker 已达上限 ${maxRunning}`);
        // 停止后不复用编号，旧消息不会串到新 worker。
        const used = workers.map(a => Number(/^w(\d+)\./.exec(a.address)?.[1] ?? 0));
        const address = agentAddress(`w${Math.max(0, ...used) + 1}`, me.channel, me.host);
        enlistAgent(store, address, { grants, targets: ids, model: ref, now: now() });
        const dispatched = task
          ? mailbox.send!({ to: address, body: task.body, chain_id: task.chain_id, reply_to: task.reply_to }, { caller, request_id }, { deferNotify: true })
          : undefined;
        return { address, model: ref, grants, targets, dispatched };
      });
      if (spawned.dispatched) {
        spawned.dispatched.notify();
        turns?.settleOutbox?.(caller, spawned.dispatched.result.id);
      }
      let sleep: { until: string } | undefined;
      if (sleep_minutes !== undefined) {
        if (turns?.sleep) {
          sleep = turns.sleep(caller, sleep_minutes);
        } else {
          const until = new Date(now().getTime() + sleep_minutes * 60_000).toISOString();
          store.setSleep(
            caller,
            until,
            null,
            spawned.dispatched
              ? { chain_id: spawned.dispatched.result.chain_id, peer_run_id: spawned.dispatched.peer_run_id }
              : undefined,
          );
          sleep = { until };
        }
      }
      prewarmDesktop(spawned.address, grants);
      return {
        address: spawned.address,
        model: spawned.model,
        grants: spawned.grants,
        targets: spawned.targets,
        ...(spawned.dispatched ? { message_id: spawned.dispatched.result.id, chain_id: spawned.dispatched.result.chain_id } : {}),
        ...(sleep ? { sleep_until: sleep.until } : {}),
      };
    },
  });

  add({
    name: 'worker.update',
    description: '修改一个未停止 worker 的模型、授予的 cmd 前缀或目标（至少提供 model、grants、targets 之一）。main 只能修改本频道的。\n更换模型时会重置该 worker 的 session_id；若它此前因模型不可用（no_model）暂停，换为可用模型后自动清除暂停态并唤醒继续处理信箱消息，同时保留其 desktop 工作区文件。',
    schema: z.strictObject({
      address: text,
      model: text.optional(),
      grants: z.array(text).optional(),
      targets: z.array(text).optional(),
    }).refine(
      ({ model, grants, targets }) => model !== undefined || grants !== undefined || targets !== undefined,
      '至少提供 model、grants、targets 之一',
    ),
    roles: ['main', 'user'], risk: 'internal',
    details: describeWorkerModels,
    execute({ address, model, grants, targets }, { caller }) {
      const { me, worker, existing } = requireWorker(caller, address, '修改');
      if (me === 'user' && (grants !== undefined || targets !== undefined) && !store.isOwner(caller)) {
        throw new CmdError('FORBIDDEN', '只有管理员可以修改 worker 的授予权限和目标');
      }
      if (existing.stopped_at !== null) throw new CmdError('INVALID_ARGUMENTS', `worker 已停止，不能修改：${address}`);
      if (store.openTurn(address)) throw new CmdError('CONFLICT', `worker 正在运行中，请等待当前轮次结束或先暂停/停止后再修改：${address}`);
      if (grants !== undefined) validateGrants(grants);
      const ids = targets === undefined ? undefined : resolveTargets(agentAddress('main', worker.channel, worker.host), targets);
      const resolvedModel = model === undefined ? undefined : resolveWorkerModel(worker.project, worker.channel, model);
      const updated = store.transaction(() => {
        const current = store.getAgent(address);
        if (!current || current.stopped_at !== null) throw new CmdError('INVALID_ARGUMENTS', `worker 已停止，不能修改：${address}`);
        if (store.openTurn(address)) throw new CmdError('CONFLICT', `worker 正在运行中，请等待当前轮次结束或先暂停/停止后再修改：${address}`);
        const change: AgentChange = {};
        if (resolvedModel !== undefined) {
          change.model = resolvedModel;
          if (resolvedModel !== current.model) {
            change.session_id = randomUUID();
            store.providerSessions.delete(agentId(worker));
          }
        }
        if (grants !== undefined) change.grants = grants;
        if (ids !== undefined) change.targets = ids;
        const resumed = resolvedModel !== undefined
          && current.paused_report !== null
          && current.pause_code === 'no_model'
          && !current.emergency_locked
          && current.sweep_failed_at === null;
        if (resumed) {
          change.paused_report = null;
          change.pause_code = null;
          change.pause_message = null;
          change.failures = 0;
          change.retries = 0;
          change.unhandled_count = 0;
        }
        store.updateAgent(address, change);
        const expired = (grants !== undefined || ids !== undefined) && mailbox.expireWhere
          ? mailbox.expireWhere(row => {
            if (row.from !== address) return undefined;
            if (grants !== undefined && row.cmd !== null && mailbox.admits && !mailbox.admits(address, row.cmd, true)) {
              return 'worker 的授予权限已变更';
            }
            if (ids !== undefined && row.credential_id !== null && !ids.includes('*') && !ids.includes(row.credential_id)) {
              return 'worker 的目标授权已变更';
            }
            return undefined;
          })
          : undefined;
        return { record: store.getAgent(address)!, resumed, expired };
      });
      updated.expired?.after();
      turns?.changed?.(address);
      if (updated.resumed) turns?.wake?.(address);
      if (grants !== undefined) prewarmDesktop(address, grants);
      return {
        address,
        model: updated.record.model,
        grants: updated.record.grants,
        targets: targets ?? updated.record.targets,
        resumed: updated.resumed,
      };
    },
  });

  add({
    name: 'worker.stop',
    description: '停止一个 worker，回收它的 desktop 和浏览器会话，里面的文件不再保留。main 只能停本频道的。\n中途失败时返回没有完成的那一项，再调用一次只做剩下的。',
    schema: z.strictObject({ address: text }),
    roles: ['user', 'main'], risk: 'internal',
    async execute({ address }, { caller }) {
      const { me, worker } = requireWorker(caller, address, '停止');

      // 先提交：后面失败时也不会再唤醒。main 自己停的不写通知，也就不唤醒 main。
      // 它在 daemon 重启前留下的确认请求一起作废，已停止的再停一次也照做。
      const stop = store.transaction(() => {
        const fresh = !store.getAgent(address)?.stopped_at;
        if (fresh) {
          store.updateAgent(address, { stopped_at: now().toISOString() });
          store.closeInbox(address);
        }
        const report = fresh && me === 'user'
          ? mailbox.systemEvent(worker.channel, '已停止', {
              type: 'worker.stopped',
              object: `agent:${address}`,
              caller,
              triggered_by: userAccountOf(caller) ?? null,
            })
          : undefined;
        return { report, dropped: mailbox.dropApprovals({ from: address }) };
      });
      if (stop.report) mailbox.publish(stop.report);
      stop.dropped();
      daemon.agents.revoke(address);

      turns?.changed?.(address);
      const markSweepFailed = (reason: string) => {
        store.updateAgent(address, { sweep_failed_at: now().toISOString(), sweep_failed_reason: reason });
        turns?.changed?.(address);
      };
      async function step(what: string, work: () => Promise<unknown>) {
        try {
          await work();
        } catch (e) {
          const reason = sanitizeCleanupReason(e, what);
          markSweepFailed(reason);
          console.error(`worker.stop ${address} ${what}失败：${e instanceof Error ? e.message : typeof e}`);
          throw new Error(`${address} 已停止，但${what}没有完成（${reason}）；再调用一次 worker.stop 继续`);
        }
      }
      if (turns) await step('结束正在运行的一轮', () => turns.kill(address));
      await step('结束 shell 命令', () => shell.end(address));
      // 在途的调用可能还卡在 desktops.ensure，提前删了 desktop 会被它重新建出来。
      if (!await daemon.settled(address, settleMs)) {
        markSweepFailed('仍有进行中的调用未结束，请稍后重试清理');
        throw new Error(`${address} 已停止，但还有调用没有结束，desktop 还在；稍后再调用一次 worker.stop 继续`);
      }
      await step('关闭浏览器会话', () => browser.closeFor(address));
      await prewarming.get(address)?.catch(() => undefined);
      await step('删除 desktop', async () => {
        const id = desktopId(worker);
        // 只删本库的：别的库留下的同名 desktop 由管理员决定。
        if ((await desktops.list()).some(d => d.id === id)) await desktops.remove(id);
        else await desktops.removeWorkspace(id);
      });
      if (turns) await step('清理工作目录', () => turns.removeVolume(address));
      const latest = store.getAgent(address);
      if (latest?.sweep_failed_at !== null || latest?.sweep_failed_reason !== null) {
        store.updateAgent(address, { sweep_failed_at: null, sweep_failed_reason: null });
        turns?.changed?.(address);
      }
      return { address, stopped: true };
    },
  });
}

// 白名单映射停止/清理失败的脱敏原因，绝不透出宿主机绝对路径、令牌或原始堆栈。
export function sanitizeCleanupReason(error: unknown, stepLabel?: string): string {
  const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  const combined = `${msg}\n${stderr}`;
  if (/desktop 镜像\s+octopus-desktop:\d+\s+未准备|No such image|Unable to find image/i.test(combined)) {
    return '缺少工作区镜像 octopus-desktop:1，请管理员运行 pnpm desktop-image 后重试清理';
  }
  if (/本机没有可用的 Docker/i.test(combined) || (code === 'ENOENT' && /docker/i.test(combined))) {
    return '本机没有可用的 Docker，请安装并启动 Docker 后重试清理';
  }
  if (/工作区卷不属于当前数据库/.test(combined)) {
    return '工作区卷不属于当前实例，请管理员检查 Docker 卷配置';
  }
  if (/Docker 无法管理|Cannot connect to the Docker daemon|docker daemon|Docker 不在/i.test(combined)) {
    return 'Docker 服务不可用，请确认 Docker 已运行后重试清理';
  }
  if (['EACCES', 'EPERM', 'EROFS'].includes(code) || /\b(?:EACCES|EPERM|EROFS)\b|Permission denied|Read-only file system/i.test(combined)) {
    return '工作区目录权限不足，请检查目录权限或 Docker 服务后重试清理';
  }
  if (['EBUSY', 'ETIMEDOUT', 'ABORT_ERR'].includes(code) || /\b(?:EBUSY|ETIMEDOUT)\b|timed out|操作已取消/i.test(combined)) {
    return '工作区清理超时或资源被占用，请稍后重试清理';
  }
  switch (stepLabel) {
    case '结束正在运行的一轮': return '未能结束正在运行的任务，请重试清理';
    case '结束 shell 命令': return '未能结束终端命令，请重试清理';
    case '关闭浏览器会话': return '关闭浏览器会话失败，请重试清理';
    case '删除 desktop': return '清理工作区容器或目录失败，请检查 Docker 后重试清理';
    case '清理工作目录': return '清理工作目录失败，请重试清理';
    default: return '工作区清理未完成，请重试清理';
  }
}
