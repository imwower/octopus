// 全局浏览器（第 6.2.4、8.5 节）：browser.* 给 worker 在内置浏览器上操作页面，browsers.* 给浏览器页管理引擎、服务容器。
// 容器的创建、RPC 和 VNC 转发在 browser-container.ts；这里管引擎状态、页面归属。
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentOf } from './address.ts';
import { saveArtifact } from './artifact.ts';
import { BROWSER_CHROME_IMAGE, BROWSER_FIREFOX_IMAGE, type BuildProgress, BrowserRpcError, BrowserRpcLost, type BrowserContainers, type BrowserPageInfo } from './browser-container.ts';
import type { Register, VncAttach } from './index.ts';
import { BUILTIN_BROWSERS, builtinBrowserTarget, type BuiltinBrowserTarget, type BrowserEngineStatus, type Apps } from './apps.ts';
import type { Log } from './log.ts';
import type { Store } from './store.ts';
import { ensureActive } from './worker.ts';

export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const IDLE_TTL_MS = 60 * 60_000;
interface BrowserLease {
  expiresAt: number;
  inFlightOps: number;
  viewers: number;
  timer?: ReturnType<typeof setTimeout>;
}

export const BROWSER_ENGINES = [
  { id: 'container:chrome', kind: 'container', browser: 'chrome', label: '容器 Chrome', displayLabel: 'Chrome', image: BROWSER_CHROME_IMAGE, supported: true },
  { id: 'container:firefox', kind: 'container', browser: 'firefox', label: '容器 Firefox', displayLabel: 'Firefox', image: BROWSER_FIREFOX_IMAGE, supported: true },
] as const;
type Engine = typeof BROWSER_ENGINES[number];
export interface BrowserEngineInstall extends BuildProgress { state: 'running' | 'failed'; error?: string }
export interface BrowserEngineView {
  id: string; kind: Engine['kind']; browser: Engine['browser']; label: string; target: string;
  supported: true; installed: boolean; enabled: boolean; status: BrowserEngineStatus; install?: BrowserEngineInstall;
}
export interface BrowserEngineEvent { type: 'browser.engine'; engine: BrowserEngineView }
export interface BrowserAppItem {
  name: string; label: string; engine: string; vnc_id: string; pages: BrowserPageInfo[];
  status: 'running' | 'stopped' | 'engine_disabled' | 'engine_unavailable';
  expires_at: string | null;
}
export interface BrowserOptions {
  store: Store;
  // artifact 的后端目录，截图存在这里
  artifacts: string;
  container: BrowserContainers;
  emit?: (event: BrowserEngineEvent) => void;
  emitAsset?: (channel: string) => void;
  maxBytes?: number;
  idleTtlMs?: number;
  log?: Pick<Log, 'write'>;
  now?: () => Date;
}

const pageResult = z.object({ page_id: z.string(), url: z.string(), title: z.string(), snapshot: z.string() });
const shotResult = z.object({ page_id: z.string(), png_base64: z.string() });
const clickResult = z.object({ page_id: z.string(), url: z.string(), title: z.string() });
const typeResult = z.object({ page_id: z.string() });
const scrollResult = z.object({ page_id: z.string(), scroll_x: z.number(), scroll_y: z.number() });
const waitResult = z.object({ page_id: z.string(), matched: z.literal(true) });
const activatedResult = z.object({ activated: z.literal(true) });
const closedResult = z.object({ closed: z.literal(true) });

const browserDomainConfigSchema = z.object({
  allow_domains: z.array(z.string()).default([]),
  deny_domains: z.array(z.string()).default([]),
});

function ipv4FromMappedIpv6(host: string): string | null {
  const dotted = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    return octets.every(n => n >= 0 && n <= 255) ? octets.join('.') : null;
  }
  const hex = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

const normalizeHost = (host: string) => {
  const stripped = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return ipv4FromMappedIpv6(stripped) ?? stripped;
};
function domainMatches(host: string, domains: readonly string[]): boolean {
  const target = normalizeHost(host);
  if (!target) return false;
  return domains.some(domain => {
    const entry = normalizeHost(domain);
    if (!entry) return false;
    return entry.startsWith('*.') ? target.endsWith(entry.slice(1)) && target.length > entry.length - 1 : target === entry;
  });
}

export function browserDomainPolicy(store: Pick<Store, 'getApp'>): { allow_domains: string[]; deny_domains: string[] } {
  const saved = store.getApp('browser');
  const parsed = browserDomainConfigSchema.safeParse(saved?.config ?? {});
  return parsed.success ? parsed.data : { allow_domains: [], deny_domains: [] };
}

export function checkBrowserUrl(rawUrl: string, allowDomains: readonly string[], denyDomains: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CmdError('INVALID_ARGUMENTS', '无效的浏览器网址，仅支持 http:// 或 https://');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CmdError('INVALID_ARGUMENTS', '浏览器仅支持 http:// 或 https:// 协议');
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) throw new CmdError('INVALID_ARGUMENTS', '浏览器网址缺少有效主机名');
  if (domainMatches(host, denyDomains)) {
    throw new CmdError('FORBIDDEN', `浏览器目标域名被禁止访问：${host}`);
  }
  if (allowDomains.length > 0 && !domainMatches(host, allowDomains)) {
    throw new CmdError('FORBIDDEN', `浏览器目标域名不在允许白名单内：${host}`);
  }
  return parsed;
}

// 仅当配置了非空域名白名单且目标 URL 命中白名单（且未被禁止）时返回 true，用于 auto_run 只读浏览放行。
export function isBrowserUrlWhitelisted(store: Pick<Store, 'getApp'>, rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false;
  const { allow_domains, deny_domains } = browserDomainPolicy(store);
  if (allow_domains.length === 0) return false;
  try {
    checkBrowserUrl(rawUrl, allow_domains, deny_domains);
    return true;
  } catch {
    return false;
  }
}

const text = z.string().trim().min(1);
const serviceNameSchema = text.describe('浏览器服务名（见 target.list）');
const takeoverPage = z.strictObject({ target: text.describe('浏览器名称（见 browsers.list）'), page_id: text });
// 按结果不明记录，同一 request_id 不重放（第 4.6 节）。
const unknownResult = () => new CmdError('EXECUTION_FAILED', '与浏览器的连接中断或超时，无法确认操作是否完成；这次调用不会重放', { uncertain: true });
const pageGone = () => new CmdError('INVALID_ARGUMENTS', '页面不存在或已关闭，page_id 以 browser.new_page 返回的为准');
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);


export function createBrowser({ store, artifacts, container, log, emit = () => {}, emitAsset = () => {}, maxBytes = MAX_SCREENSHOT_BYTES, idleTtlMs = IDLE_TTL_MS, now = () => new Date() }: BrowserOptions) {
  const leases = new Map<string, BrowserLease>();
  // 浏览器服务名 → 页面 → 打开它的 worker。只在内存里：服务容器重启后页面都不在了。
  const pages = new Map<string, Map<string, string>>();
  const installed = new Map<string, boolean>();
  const serviceTasks = new Map<string, Promise<void>>();
  let containersRecovered = false;
  let recovery: Promise<void> | undefined;
  const installs = new Map<string, BrowserEngineInstall>();
  const activeInstalls = new Map<string, { abort: AbortController; settled: Promise<void> }>();
  let stopped = false;
  let dockerUp = false;
  let deps: { apps: Pick<Apps, 'browserApp' | 'expireBrowserEngine'> } | undefined;
  const linked = () => {
    if (!deps) throw new Error('浏览器还没有就绪');
    return deps;
  };

  const engineOf = (id: string) => BROWSER_ENGINES.find(e => e.id === id);
  function engineStatus(id: string): BrowserEngineStatus {
    const engine = engineOf(id);
    if (!engine) return 'unavailable';
    if (installs.get(id)?.state === 'running') return 'installing';
    if (!dockerUp) return 'unavailable';
    if (!installed.get(id)) return 'not_installed';
    return store.isBrowserEngineDisabled(id) ? 'disabled' : 'ready';
  }
  async function refreshImage(engine: Engine) {
    if (!dockerUp || installs.get(engine.id)) return;
    const found = await container.imageInstalled(engine.image);
    if (!installs.has(engine.id)) installed.set(engine.id, found);
  }
  async function refreshInstalled() {
    dockerUp = await container.dockerAvailable();
    if (dockerUp) await recoverContainers();
    await Promise.all(BROWSER_ENGINES.map(refreshImage));
  }
  function engineView(engine: Engine): BrowserEngineView {
    const status = engineStatus(engine.id);
    const install = installs.get(engine.id);
    return {
      id: engine.id, kind: engine.kind, browser: engine.browser, label: engine.label,
      target: engine.image,
      supported: true, installed: status === 'ready' || status === 'disabled', enabled: status === 'ready', status,
      ...(install ? { install } : {}),
    };
  }
  function changed(engine: Engine) {
    const view = engineView(engine);
    emit({ type: 'browser.engine', engine: view });
    return view;
  }
  async function installImage(engine: Engine, signal: AbortSignal) {
    const { id } = engine;
    try {
      await container.buildImage(id, progress => {
        if (stopped || signal.aborted) return;
        installs.set(id, { state: 'running', ...progress, percent: Math.min(progress.percent, 99) });
        changed(engine);
      }, signal);
      if (stopped || signal.aborted) return;
      const found = await container.imageInstalled(engine.image);
      if (stopped || signal.aborted) return;
      if (!found) throw new Error('构建后未找到镜像');
      dockerUp = true;
      for (const service of BUILTIN_BROWSERS.filter(s => s.engine === id)) {
        await serviceTask(service.name, async () => {
          const owned = await ownedContainers();
          for (const c of owned) {
            if (stopped || signal.aborted) return;
            if (c.service === service.name && c.image !== engine.image) await stopApp(service.name, c.name);
          }
        });
      }
      if (stopped || signal.aborted) return;
      store.setBrowserEngineEnabled(id, true);
      installed.set(id, true);
      installs.delete(id);
    } catch (e) {
      if (stopped || signal.aborted) return;
      console.error('浏览器引擎安装失败', e);
      installed.set(id, false);
      const progress = installs.get(id);
      installs.set(id, { step: progress?.step ?? 0, total: progress?.total ?? 0, percent: progress?.percent ?? 0,
        state: 'failed', message: '安装失败', error: '安装失败，请检查 Docker 与网络后重试。' });
    }
    changed(engine);
  }
  function knownEngine(id: string) {
    const engine = engineOf(id);
    if (!engine) throw new CmdError('INVALID_ARGUMENTS', `没有这种浏览器：${id}`);
    return engine;
  }
  function readyEngine(id: string) {
    const status = engineStatus(knownEngine(id).id);
    if (status === 'ready') return;
    throw new CmdError('INVALID_ARGUMENTS', status === 'disabled' ? `浏览器已停用：${id}` : status === 'not_installed' ? `浏览器还没安装：${id}` : `浏览器暂不可用：${id}`);
  }

  function browserAppNamed(name: string) {
    const target = builtinBrowserTarget(name);
    if (!target) throw new CmdError('INVALID_ARGUMENTS', `没有这个浏览器：${name}`);
    return target;
  }
  function serviceItem(service: BuiltinBrowserTarget, running: boolean, pages: BrowserPageInfo[] = []): BrowserAppItem {
    const status = engineStatus(service.engine);
    const lease = running && leases.get(service.name);
    return {
      ...service, vnc_id: `svc:${service.name}`, pages,
      expires_at: lease ? new Date(deadline(lease, now().getTime())).toISOString() : null,
      status: status === 'disabled' ? 'engine_disabled' : status !== 'ready' ? 'engine_unavailable' : running ? 'running' : 'stopped',
    };
  }
  // 同一实例的启动、停止和清空登录态按请求顺序执行。
  function serviceTask<T>(name: string, run: () => Promise<T>): Promise<T> {
    const result = (serviceTasks.get(name) ?? Promise.resolve()).then(run);
    const settled = result.then(() => {}, () => {});
    serviceTasks.set(name, settled);
    void settled.then(() => {
      if (serviceTasks.get(name) === settled) serviceTasks.delete(name);
    });
    return result;
  }

  function forgetLease(name: string) {
    clearTimeout(leases.get(name)?.timer);
    leases.delete(name);
  }

  async function stopApp(name: string, ownedName?: string) {
    await container.stopApp(name, ownedName);
    forgetLease(name);
    pages.delete(name);
  }

  // 连接和操作期间持续算作使用，只在最后一次释放后计时，不为每帧 VNC 数据重置定时器。
  function deadline(lease: BrowserLease, at: number) {
    return lease.inFlightOps || lease.viewers ? Math.max(lease.expiresAt, at + idleTtlMs) : lease.expiresAt;
  }

  function scheduleExpiry(name: string, lease: BrowserLease) {
    clearTimeout(lease.timer);
    if (stopped || lease.inFlightOps || lease.viewers) return;
    lease.timer = setTimeout(() => {
      void serviceTask(name, async () => {
        // 排队期间可能已续期，或手动停掉后重新启动了同名实例。
        if (leases.get(name) !== lease || lease.inFlightOps || lease.viewers) return;
        if (lease.expiresAt > now().getTime()) return scheduleExpiry(name, lease);
        try {
          await stopApp(name);
        } catch {
          log?.write('error', 'browser', `空闲浏览器 ${name} 自动停止失败`);
          if (!stopped) extendLease(name);
          return;
        }
        log?.write('info', 'browser', `浏览器 ${name} 空闲到期，已停止并保留登录态`);
      });
    }, lease.expiresAt - now().getTime()).unref();
  }

  function extendLease(name: string, ttlMs = idleTtlMs, kind?: 'inFlightOps' | 'viewers') {
    const at = now().getTime();
    const lease = leases.get(name) ?? { expiresAt: at + idleTtlMs, inFlightOps: 0, viewers: 0 };
    if (kind) lease[kind]++;
    lease.expiresAt = Math.max(deadline(lease, at), at + ttlMs);
    if (!stopped) {
      leases.set(name, lease);
      scheduleExpiry(name, lease);
    }
    return lease;
  }

  function beginUse(name: string, kind: 'inFlightOps' | 'viewers') {
    const lease = extendLease(name, idleTtlMs, kind);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lease[kind]--;
      if (leases.get(name) === lease) extendLease(name);
    };
  }

  async function ownedContainers() {
    return dockerUp ? await container.listOwned() : [];
  }

  function liveApps(owned: Awaited<ReturnType<typeof ownedContainers>>) {
    return new Map(owned.filter(c => c.running).map(c => [c.name, c.image]));
  }

  function recoverContainers() {
    if (containersRecovered || stopped) return;
    recovery ??= (async () => {
      const owned = await ownedContainers();
      if (stopped) return;
      await container.cleanupStaleWindows(owned);
      for (const c of owned) {
        if (stopped) return;
        if (c.service === null) continue;
        const service = builtinBrowserTarget(c.service);
        if (!service || !c.persistent || c.image !== knownEngine(service.engine).image) await stopApp(c.service, c.name);
        else if (c.running && c.name === container.serviceName(service.name)) extendLease(service.name);
      }
      containersRecovered = true;
    })().finally(() => { recovery = undefined; });
    return recovery;
  }

  async function withRunning<T>(service: BuiltinBrowserTarget, run: (target: string) => Promise<T>) {
    if (!containersRecovered) await refreshInstalled();
    const { target, release } = await serviceTask(service.name, async () => {
      readyEngine(service.engine);
      const { name } = await container.ensureApp(service.name, service.engine, () => {
        pages.delete(service.name);
        forgetLease(service.name);
        extendLease(service.name);
      });
      readyEngine(service.engine);
      return { target: name, release: beginUse(service.name, 'inFlightOps') };
    });
    try {
      return await run(target);
    } finally {
      release();
    }
  }

  function owned(service: string, page_id: string, caller: string) {
    if (pages.get(service)?.get(page_id) !== caller) throw pageGone();
  }
  function forget(service: string, page_id: string) {
    pages.get(service)?.delete(page_id);
  }

  // 调桥的一个操作。uncertain 为会改动页面的操作：连接中断或回复不完整时按结果不明处理。
  async function operate<S extends z.ZodType>(service: string, name: string, method: string, params: Record<string, unknown>, result: S, uncertain: boolean): Promise<z.output<S>> {
    let reply: unknown;
    try {
      reply = await container.rpc(name, method, params);
    } catch (e) {
      if (e instanceof BrowserRpcLost) {
        throw uncertain ? unknownResult() : new Error('与浏览器的连接中断或超时，请再试一次');
      }
      if (!(e instanceof BrowserRpcError)) throw e;
      if (e.code === 'NOT_FOUND' && /page_id/.test(e.message)) {
        if (typeof params.page_id === 'string') forget(service, params.page_id);
        throw pageGone();
      }
      if (e.code === 'NOT_FOUND') throw new CmdError('INVALID_ARGUMENTS', `页面上没有匹配的元素：${String(params.selector)}`);
      if (e.code === 'BROWSER_RESTARTED' || e.code === 'BROWSER_UNAVAILABLE') {
        pages.delete(service);
        throw new Error('浏览器重启了，之前打开的页面都不在了；再调用 browser.new_page 打开');
      }
      if (e.code === 'NAVIGATION_FAILED') throw new Error(`打开网址失败：${/net::(ERR_[A-Z_]+)/.exec(e.message)?.[1] ?? '网址打不开'}`);
      if (e.code === 'TIMEOUT') throw new Error('页面操作超时');
      if (e.code === 'ARTIFACT_TOO_LARGE') throw new CmdError('INVALID_ARGUMENTS', `截图超过 ${maxBytes / 1024 / 1024} MiB，可以不截整页再试`);
      console.error(`浏览器 ${method} 失败：${e.code} ${e.message.replace(/\s+/g, ' ').slice(0, 300)}`);
      throw new Error('浏览器操作失败');
    }
    const parsed = result.safeParse(reply);
    if (!parsed.success) {
      if (uncertain) throw unknownResult();
      throw new Error('浏览器的回复不完整，请再试一次');
    }
    return parsed.data;
  }

  function controlPage<S extends z.ZodType>(target: string, page_id: string, method: string, result: S) {
    const found = browserAppNamed(target);
    return serviceTask(found.name, async () => {
      const name = container.serviceName(found.name);
      if (!(await container.isRunning(name, knownEngine(found.engine).image))) throw new CmdError('INVALID_ARGUMENTS', '浏览器未启动');
      const release = beginUse(found.name, 'inFlightOps');
      try {
        const reply = await operate(found.name, name, method, { page_id }, result, true);
        if (method === 'close_page') forget(found.name, page_id);
        return reply;
      } finally {
        release();
      }
    });
  }

  async function publicPages(target: string) {
    const listed = await container.listPages(target);
    return listed.map(page => {
      const url = URL.parse(page.url);
      if (!url || (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) return page;
      return { ...page, title: '', url: page.url.split(/[?#]/, 1)[0] };
    });
  }

  return {
    engineStatus,

    // daemon 启动时：查镜像装没装，删掉上次留下的旧版登录容器。查不到（如 Docker 没有运行）只记日志。
    async startup() {
      try {
        await refreshInstalled();
      } catch (e) {
        console.error(`浏览器启动检查失败：${errorText(e)}`);
      }
    },

    register(add: Register, linkedDeps: NonNullable<typeof deps>) {
      deps = linkedDeps;
      const service = (caller: string, name: string, cmd: string) => linked().apps.browserApp(caller, name, cmd);
      const HOST_NOTE = 'host 是浏览器服务名（target.list 里类型为 browser 的目标）；服务停着时会自动启动，重新启动后之前打开的页面都不在了。';

      async function enforcePageUrl(serviceName: string, target: string, page_id: string, actualUrl: string) {
        const { allow_domains, deny_domains } = browserDomainPolicy(store);
        try {
          checkBrowserUrl(actualUrl, allow_domains, deny_domains);
        } catch (e) {
          await container.rpc(target, 'close_page', { page_id }).catch(() => {});
          forget(serviceName, page_id);
          if (e instanceof CmdError && e.code === 'FORBIDDEN') throw e;
          throw new CmdError('FORBIDDEN', `浏览器页面跳转至受限地址，已自动关闭：${actualUrl}`);
        }
      }

      async function withOwnedPage<T>(
        cmdName: string,
        name: string,
        page_id: string,
        caller: string,
        signal: AbortSignal | undefined,
        fn: (ctx: { agent: ReturnType<typeof agentOf>; found: BuiltinBrowserTarget; target: string }) => Promise<T>,
      ): Promise<T> {
        const agent = agentOf(store, caller);
        const found = service(caller, name, cmdName);
        owned(found.name, page_id, caller);
        return withRunning(found, target => {
          owned(found.name, page_id, caller);
          ensureActive(store, caller, signal);
          return fn({ agent, found, target });
        });
      }

      add({
        name: 'browser.new_page',
        description: `新开一个页面并打开网址（http、https），返回 page_id、最终网址、标题和页面的无障碍快照（最多 40000 字符）。\n${HOST_NOTE}`
          + '浏览器和你的 desktop 分开运行，打不开 desktop 里的文件。连接中断或超时时返回错误，页面可能已经打开。',
        schema: z.strictObject({ host: serviceNameSchema, url: z.url({ protocol: /^https?$/ }) }),
        roles: ['worker'], risk: 'external', grantable: true,
        async execute({ host: name, url }, { caller, signal }) {
          agentOf(store, caller);
          const found = service(caller, name, 'browser.new_page');
          const { allow_domains, deny_domains } = browserDomainPolicy(store);
          checkBrowserUrl(url, allow_domains, deny_domains);
          ensureActive(store, caller, signal);
          return withRunning(found, async target => {
            ensureActive(store, caller, signal);
            const page = await operate(found.name, target, 'new_page', { url }, pageResult, true);
            await enforcePageUrl(found.name, target, page.page_id, page.url);
            const own = pages.get(found.name) ?? new Map<string, string>();
            own.set(page.page_id, caller);
            pages.set(found.name, own);
            return page;
          });
        },
      });

      add({
        name: 'browser.snapshot',
        description: '只读获取你打开的一个页面当前的无障碍树快照（最多 40000 字符）、最终网址与标题，适合点击、输入、滚动或等待后低成本确认页面状态。',
        schema: z.strictObject({ host: serviceNameSchema, page_id: text }),
        roles: ['worker'], risk: 'read', grantable: true,
        async execute({ host: name, page_id }, { caller, signal }) {
          return withOwnedPage('browser.snapshot', name, page_id, caller, signal, async ({ found, target }) => {
            const page = await operate(found.name, target, 'snapshot', { page_id }, pageResult, false);
            await enforcePageUrl(found.name, target, page_id, page.url);
            return page;
          });
        },
      });

      add({
        name: 'browser.scroll',
        description: '滚动你打开的页面：传 selector 时滚动至匹配元素可见，否则按方向（默认 down）与像素量（默认 600）滚动视口，返回滚动后的 scroll_x 和 scroll_y。',
        schema: z.strictObject({
          host: serviceNameSchema,
          page_id: text,
          direction: z.enum(['up', 'down', 'left', 'right']).optional(),
          amount: z.int().min(1).max(10000).optional(),
          selector: text.optional(),
        }),
        roles: ['worker'], risk: 'recoverable', grantable: true,
        async execute({ host: name, page_id, direction, amount, selector }, { caller, signal }) {
          return withOwnedPage('browser.scroll', name, page_id, caller, signal, ({ found, target }) =>
            operate(found.name, target, 'scroll', { page_id, ...(direction ? { direction } : {}), ...(amount !== undefined ? { amount } : {}), ...(selector ? { selector } : {}) }, scrollResult, false));
        },
      });

      add({
        name: 'browser.wait_for',
        description: '等待你打开的页面就绪或等待匹配 CSS 选择器的元素达到指定状态（visible/hidden/attached/detached，默认 visible），超时上限 30 秒。',
        schema: z.strictObject({
          host: serviceNameSchema,
          page_id: text,
          selector: text.optional(),
          state: z.enum(['visible', 'hidden', 'attached', 'detached']).optional(),
          timeout_ms: z.int().min(100).max(30_000).optional(),
        }),
        roles: ['worker'], risk: 'read', grantable: true,
        async execute({ host: name, page_id, selector, state, timeout_ms }, { caller, signal }) {
          return withOwnedPage('browser.wait_for', name, page_id, caller, signal, ({ found, target }) =>
            operate(found.name, target, 'wait_for', { page_id, ...(selector ? { selector } : {}), ...(state ? { state } : {}), ...(timeout_ms !== undefined ? { timeout_ms } : {}) }, waitResult, false));
        },
      });

      add({
        name: 'browser.press',
        description: '向你打开的页面发送按键（如 Enter、Escape、Tab、ArrowDown 等），可选先聚焦匹配 selector 的元素并附带修饰键（Alt/Control/Meta/Shift）。',
        schema: z.strictObject({
          host: serviceNameSchema,
          page_id: text,
          key: text.max(64),
          selector: text.optional(),
          modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional(),
        }),
        roles: ['worker'], risk: 'external', grantable: true,
        async execute({ host: name, page_id, key, selector, modifiers }, { caller, signal }) {
          return withOwnedPage('browser.press', name, page_id, caller, signal, async ({ found, target }) => {
            const res = await operate(found.name, target, 'press', { page_id, key, ...(selector ? { selector } : {}), ...(modifiers ? { modifiers } : {}) }, clickResult, true);
            await enforcePageUrl(found.name, target, page_id, res.url);
            return res;
          });
        },
      });

      add({
        name: 'browser.navigate',
        description: '在你打开的页面上执行刷新（reload）、后退（back）或前进（forward），返回操作后的网址和标题。',
        schema: z.strictObject({
          host: serviceNameSchema,
          page_id: text,
          action: z.enum(['reload', 'back', 'forward']),
        }),
        roles: ['worker'], risk: 'external', grantable: true,
        async execute({ host: name, page_id, action }, { caller, signal }) {
          return withOwnedPage('browser.navigate', name, page_id, caller, signal, async ({ found, target }) => {
            const res = await operate(found.name, target, 'navigate', { page_id, action }, clickResult, true);
            await enforcePageUrl(found.name, target, page_id, res.url);
            return res;
          });
        },
      });

      add({
        name: 'browser.screenshot',
        description: `截取你打开的一个页面当前可见的部分（full_page: true 截整页），存成 PNG 产物，返回 artifact 引用；图片不经过你。\n截图不超过 ${maxBytes / 1024 / 1024} MiB。`,
        schema: z.strictObject({ host: serviceNameSchema, page_id: text, full_page: z.boolean().optional() }),
        roles: ['worker'], risk: 'read', grantable: true,
        async execute({ host: name, page_id, full_page }, { caller, signal }) {
          return withOwnedPage('browser.screenshot', name, page_id, caller, signal, async ({ agent, found, target }) => {
            const { allow_domains, deny_domains } = browserDomainPolicy(store);
            const listed = (await container.listPages(target).catch(() => [])).find(p => p.page_id === page_id);
            const currentUrl = listed?.url
              ?? (allow_domains.length > 0 || deny_domains.length > 0
                ? (await operate(found.name, target, 'snapshot', { page_id }, pageResult, false)).url
                : undefined);
            if (currentUrl !== undefined) await enforcePageUrl(found.name, target, page_id, currentUrl);
            const shot = await operate(found.name, target, 'screenshot', { page_id, full_page: full_page ?? false }, shotResult, false);
            const data = Buffer.from(shot.png_base64, 'base64');
            if (data.length > maxBytes) throw new CmdError('INVALID_ARGUMENTS', `截图超过 ${maxBytes / 1024 / 1024} MiB，可以不截整页再试`);
            const artifact = saveArtifact(store, artifacts, agent, 'screenshot.png', data, now());
            emitAsset(agent.channel);
            return { page_id: shot.page_id, mime: 'image/png', ...artifact };
          });
        },
      });

      add({
        name: 'browser.click',
        description: '点击你打开的页面上第一个匹配 CSS 选择器的元素；点击触发了跳转时等新页面加载完。返回点击后的网址和标题。连接中断或超时时返回错误，点击可能已经生效。',
        schema: z.strictObject({ host: serviceNameSchema, page_id: text, selector: text }),
        roles: ['worker'], risk: 'external', grantable: true,
        async execute({ host: name, page_id, selector }, { caller, signal }) {
          return withOwnedPage('browser.click', name, page_id, caller, signal, async ({ found, target }) => {
            const res = await operate(found.name, target, 'click', { page_id, selector }, clickResult, true);
            await enforcePageUrl(found.name, target, page_id, res.url);
            return res;
          });
        },
      });

      add({
        name: 'browser.type',
        description: '在你打开的页面上第一个匹配 CSS 选择器的输入框里输入文字（插入到当前光标处）。输入的文字照常记入执行记录，密码等敏感内容请让用户在浏览器画面里自己输入。',
        schema: z.strictObject({ host: serviceNameSchema, page_id: text, selector: text, text: z.string() }),
        roles: ['worker'], risk: 'external', grantable: true,
        async execute({ host: name, page_id, selector, text: input }, { caller, signal }) {
          return withOwnedPage('browser.type', name, page_id, caller, signal, ({ found, target }) =>
            operate(found.name, target, 'type', { page_id, selector, text: input }, typeResult, true));
        },
      });

      add({
        name: 'browser.close',
        description: '关闭你打开的一个页面。',
        schema: z.strictObject({ host: serviceNameSchema, page_id: text }),
        roles: ['worker'], risk: 'recoverable', grantable: true,
        async execute({ host: name, page_id }, { caller, signal }) {
          return withOwnedPage('browser.close', name, page_id, caller, signal, async ({ found, target }) => {
            await operate(found.name, target, 'close_page', { page_id }, closedResult, true);
            forget(found.name, page_id);
            return { closed: true };
          });
        },
      });

      add({
        name: 'browser.renew',
        description: '从现在起延长运行中浏览器的保留时间（默认 60 分钟，1 到 180 分钟），不缩短已有期限。返回 running、expires_at 和 remaining_sec，已停止时不会启动。',
        schema: z.strictObject({ host: serviceNameSchema, minutes: z.int().min(1).max(180).optional() }),
        roles: ['worker'], risk: 'recoverable', grantable: true,
        async execute({ host, minutes }, { caller, signal }) {
          agentOf(store, caller);
          const found = service(caller, host, 'browser.renew');
          return serviceTask(found.name, async () => {
            const up = await container.isRunning(container.serviceName(found.name), knownEngine(found.engine).image);
            ensureActive(store, caller, signal);
            if (!up) {
              forgetLease(found.name);
              return { ok: true, running: false, expires_at: null, remaining_sec: 0 };
            }
            const { expiresAt } = extendLease(found.name, minutes === undefined ? idleTtlMs : minutes * 60_000);
            return { ok: true, running: true, expires_at: new Date(expiresAt).toISOString(), remaining_sec: Math.ceil((expiresAt - now().getTime()) / 1000) };
          });
        },
      });

      add({
        name: 'browsers.engines',
        description: '列出容器浏览器引擎的安装和启用状态。',
        schema: z.strictObject({}),
        roles: ['user'], ownerOnly: true, risk: 'read',
        async execute() {
          await refreshInstalled();
          return { engines: BROWSER_ENGINES.map(engineView) };
        },
      });

      add({
        name: 'browsers.engine_update',
        description: '启用或停用一个浏览器引擎。停用时用它的浏览器服务上等待中的请求失效，运行中的服务容器一并关闭。',
        schema: z.strictObject({ id: text, enabled: z.boolean() }),
        roles: ['user'], ownerOnly: true, risk: 'internal',
        async execute({ id, enabled }) {
          const engine = knownEngine(id);
          if (installs.get(id)?.state === 'running') {
            if (enabled) return engineView(engine);
            throw new CmdError('INVALID_ARGUMENTS', '引擎正在安装中，请等待安装完成后再操作');
          }
          if (enabled) {
            dockerUp = await container.dockerAvailable();
            if (!dockerUp) throw new CmdError('EXECUTION_FAILED', 'Docker 未运行，无法启用容器引擎。');
            const found = await container.imageInstalled(engine.image);
            if (installs.get(id)?.state === 'running') return engineView(engine);
            installed.set(id, found);
            if (!found) throw new CmdError('INVALID_ARGUMENTS', `浏览器还没安装：${id}`);
            installs.delete(id);
          }
          store.setBrowserEngineEnabled(id, enabled);
          if (!enabled) {
            linked().apps.expireBrowserEngine(id);
            const using = BUILTIN_BROWSERS.filter(s => s.engine === id);
            await Promise.all(using.map(({ name }) => serviceTask(name, () => stopApp(name))));
          }
          return changed(engine);
        },
      });

      add({
        name: 'browsers.engine_install',
        description: '后台构建容器浏览器引擎的镜像。',
        schema: z.strictObject({ id: text }),
        roles: ['user'], ownerOnly: true, risk: 'internal',
        async execute({ id }) {
          const engine = knownEngine(id);
          dockerUp = await container.dockerAvailable();
          if (!dockerUp) throw new CmdError('EXECUTION_FAILED', 'Docker 未运行，无法安装容器引擎。');
          if (installs.get(id)?.state === 'running') return engineView(engine);
          if (stopped) throw new CmdError('EXECUTION_FAILED', '浏览器服务正在停止');
          installs.set(id, { state: 'running', step: 0, total: 0, percent: 0, message: '准备构建环境' });
          const view = changed(engine);
          const abort = new AbortController();
          const settled = installImage(engine, abort.signal).finally(() => activeInstalls.delete(id));
          activeInstalls.set(id, { abort, settled });
          return view;
        },
      });

      const ensureBrowserAccess = (caller: string, cmd: string, isReadOnly: boolean) => {
        if (store.isOwner(caller)) return;
        const actor = store.getUserByCaller(caller);
        if (!actor || actor.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
        const rule = store.matchRule(null, cmd, null, {
          granteeType: 'member', userId: actor.id, channelId: null, app: 'browsers', isReadOnly, nowIso: new Date().toISOString(),
        });
        if (!rule) {
          throw new CmdError('PERMISSION_DENIED', '需要管理员全局授权后才能管理浏览器服务', { can_request: true });
        }
      };

      add({
        name: 'browsers.list',
        description: '列出可用浏览器与运行中的标签页和弹窗。',
        schema: z.strictObject({}),
        roles: ['user'], risk: 'read',
        async execute(_args, { caller }) {
          ensureBrowserAccess(caller, 'browsers.list', true);
          await refreshInstalled();
          const live = liveApps(await ownedContainers());
          const apps = await Promise.all(BUILTIN_BROWSERS.filter(s => engineStatus(s.engine) === 'ready').map(async s => {
            const target = container.serviceName(s.name);
            const up = live.get(target) === knownEngine(s.engine).image;
            if (up && !leases.has(s.name)) extendLease(s.name);
            return serviceItem(s, up, up ? await publicPages(target) : []);
          }));
          return { apps };
        },
      });

      add({
        name: 'browsers.activate_page',
        description: '将运行中浏览器的指定页面或弹窗切到前景。',
        schema: takeoverPage,
        roles: ['user'], risk: 'internal',
        execute: ({ target, page_id }, { caller }) => {
          ensureBrowserAccess(caller, 'browsers.activate_page', false);
          return controlPage(target, page_id, 'activate_page', activatedResult);
        },
      });

      add({
        name: 'browsers.close_page',
        description: '关闭运行中浏览器的指定页面或弹窗。',
        schema: takeoverPage,
        roles: ['user'], risk: 'internal',
        execute: ({ target, page_id }, { caller }) => {
          ensureBrowserAccess(caller, 'browsers.close_page', false);
          return controlPage(target, page_id, 'close_page', closedResult);
        },
      });

      add({
        name: 'browsers.start',
        description: '启动一个浏览器服务。',
        schema: z.strictObject({ name: text }),
        roles: ['user'], risk: 'internal',
        async execute({ name }, { caller }) {
          ensureBrowserAccess(caller, 'browsers.start', false);
          browserAppNamed(name);
          await refreshInstalled();
          const found = browserAppNamed(name);
          readyEngine(found.engine);
          return withRunning(found, async () => serviceItem(found, true));
        },
      });

      add({
        name: 'browsers.stop',
        description: '停止一个浏览器服务；Agent 打开的页面都关闭，保留的登录态还在。',
        schema: z.strictObject({ name: text }),
        roles: ['user'], risk: 'internal',
        async execute({ name }, { caller }) {
          ensureBrowserAccess(caller, 'browsers.stop', false);
          const found = browserAppNamed(name);
          await serviceTask(name, () => stopApp(name));
          return serviceItem(found, false);
        },
      });

      add({
        name: 'browsers.clear_profile',
        description: '清空一个保留登录态的浏览器服务的登录态：服务停止，已登录的网站需要重新登录。',
        schema: z.strictObject({ name: text }),
        roles: ['user'], ownerOnly: true, risk: 'internal',
        async execute({ name }) {
          const found = browserAppNamed(name);
          await serviceTask(name, async () => {
            pages.delete(name);
            await container.clearAppState(name, found.engine);
            forgetLease(name);
          });
          return serviceItem(found, false);
        },
      });
    },

    // docker exec 在 WebSocket 握手成功后才起；租期占用在串行门禁内提前登记，握手放弃或失败时经 cancel 释放。
    async vnc(vncId: string): Promise<VncAttach | null> {
      const match = /^svc:(.+)$/.exec(vncId);
      const found = match && builtinBrowserTarget(match[1]);
      if (!found || engineStatus(found.engine) !== 'ready') return null;
      const target = container.serviceName(found.name);
      return serviceTask<VncAttach | null>(found.name, async () => {
        if (!(await container.isRunning(target, knownEngine(found.engine).image))) return null;
        let reserved: (() => void) | undefined = beginUse(found.name, 'viewers');
        const takeReservation = () => {
          const release = reserved;
          reserved = undefined;
          return release;
        };
        return Object.assign(
          (ws: Parameters<VncAttach>[0]) => {
            const release = takeReservation() ?? beginUse(found.name, 'viewers');
            ws.onClose(release);
            try {
              container.attachVnc(target, ws);
            } catch (e) {
              release();
              throw e;
            }
          },
          {
            cancel() {
              takeReservation()?.();
            },
          },
        );
      });
    },

    // worker 停止时调用：关掉它在各浏览器服务里打开的页面。容器没在运行的页面已经不在了；连接中断时抛错，页面留着下次再关。
    async closeFor(worker: string) {
      for (const [name, own] of pages) {
        const mine = [...own].filter(([, owner]) => owner === worker).map(([page]) => page);
        if (!mine.length) continue;
        await serviceTask(name, async () => {
          if (pages.get(name) !== own) return;
          const target = container.serviceName(name);
          const alive = await container.isRunning(target);
          for (const page_id of mine) {
            if (alive) {
              try {
                await container.rpc(target, 'close_page', { page_id });
              } catch (e) {
                if (!(e instanceof BrowserRpcError)) throw e;
              }
            }
            own.delete(page_id);
          }
        });
      }
    },

    // daemon 退出时：断开 RPC 连接；服务容器留着，下次用到时接着用。
    async stopAll() {
      stopped = true;
      for (const name of leases.keys()) forgetLease(name);
      const active = [...activeInstalls.values()];
      for (const install of active) install.abort.abort();
      await Promise.allSettled([...serviceTasks.values(), ...active.map(install => install.settled), recovery]);
      container.closeAllRpc();
    },
  };
}

export type Browser = ReturnType<typeof createBrowser>;
