import { registerFetchApp } from './fetch-app.ts';
import { createHostClaudeRuntime } from './host-claude.ts';
import { createNativeOpenAiRuntime } from './native-openai.ts';
import { createHostCodexRuntime } from './host-codex.ts';
import { createHostAgyRuntime } from './host-agy.ts';
import { resolveHostBinary } from './host-cli.ts';
import { join } from 'node:path';
import { CmdError } from '@octopus/catalog';
import { locateAgent } from './address.ts';
import { createDaemon, type McpCall } from './index.ts';
import { credentialReader, openCredentialSecrets, redactCredentialArgs, registerCredentialCmds, revealCredential } from './credential.ts';
import { createCredentialRefresher } from './credential-refresh.ts';
import { openAgentModels } from './agent-models.ts';
import { openAgentConfig, registerRoleCmds } from './agent-config.ts';
import { claudeCheckRunner, openProviders, registerAccountCmds, registerHostDiscoveryCmd, discoverHostProviders } from './ai-provider.ts';
import { openConductorAuth } from './conductor-auth.ts';
import { registerGrantTokenCmds } from './conductor-cmds.ts';
import { DEFAULT_MAX_UPLOAD_BYTES, getMaxUploadBytes, registerArtifactCmds } from './artifact.ts';
import { createAuth, listenRefusal, openPasswords } from './auth.ts';
import { createBrowser } from './browser.ts';
import { createBrowserContainers } from './browser-container.ts';
import { createDesktops, resolveDockerBinary, workspacesVolume } from './desktop.ts';
import { createManagedConnectors } from './managed-connectors.ts';
import { registerEventCmds } from './events.ts';
import { registerFsCmds } from './fs.ts';
import { createMailbox } from './mailbox.ts';
import { createPeer } from './peer.ts';
import { registerNodeTokenCmds } from './node-tokens.ts';
import { createConnectors, registerConnectors } from './connector.ts';
import { createHttpConnector } from './http-connector.ts';
import { createMcpConnector } from './mcp-connector.ts';
import { createModelProxy } from './model-proxy.ts';
import { createApps } from './apps.ts';
import { registerLogCmds } from './log-cmds.ts';
import { openLog, redactLogMessage } from './log.ts';
import { ensureOctopusProject, registerManageCmds } from './manage.ts';
import { createRunner, createTurns } from './runner.ts';
import { createShell } from './shell.ts';
import { registerSkillCmds } from './skills.ts';
import { stateDir } from './state.ts';
import { openStore } from './store.ts';
import { registerSystemCmds } from './system-cmds.ts';
import { registerCanvasCmds } from './canvas.ts';
import { createUiBridge, registerUiCopilotCmds } from './ui-copilot.ts';
import { registerWorkerCmds } from './worker.ts';
import { registerUserCmds } from './user.ts';

const started_at = new Date().toISOString();
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 须为 0 到 65535 的整数');
const host = process.env.OCTOPUS_HOST || '127.0.0.1';

const dir = stateDir();
const passwords = openPasswords(dir);
const refusal = await listenRefusal(host, passwords);
if (refusal) {
  console.error(refusal);
  process.exit(1);
}

const db = process.env.OCTOPUS_DB ?? 'octopus.sqlite';
const secrets = openCredentialSecrets(dir);
const store = openStore(db);
const conflict = ensureOctopusProject(store, db);
if (conflict) {
  console.error(conflict);
  store.close();
  process.exit(1);
}
const logs = openLog(dir, { bootloader: process.env.OCTOPUS_BOOTLOADER_LOG, onError: () => daemon.emitAlert() });
// 界面静态文件（apps/web），和 cmd 入口同一端口，见 design.md 第 4.2.1 节。
const web = join(import.meta.dirname, '../../web');
const turns = createTurns(store);
// 进程内的程序（第 6.2.1 节）：http、mcp 按纯凭证读令牌、账号密码或请求头，地址来自服务配置。
const desktops = createDesktops({ instance: dir, database: store.instanceId, docker: resolveDockerBinary() });
const managed = createManagedConnectors({
  stateDir: dir,
  store,
  http: () => http,
  apps: () => apps,
  mailbox: () => mailbox,
  log: logs,
  workspaceVolume: workspacesVolume(dir, store.instanceId),
  ensureWorkspaceVolume: options => desktops.ensureWorkspacesVolume(options),
  onChange: view => daemon.emitConnectorStatus(view),
});
const credentialRefresher = createCredentialRefresher({
  store,
  secrets,
  log: logs,
  onRefreshFailed: notice => { mailbox.credentialRefreshFailed(notice.credential_id, notice.credential_name, notice.reason); },
});
const workspaceToken = process.env.OCTOPUS_WORKSPACE_TOKEN;
const http = createHttpConnector({
  read: credentialReader(store, secrets, ['token', 'password', 'headers', 'key']),
  refresher: credentialRefresher,
  log: logs,
  receiveEvent: (app, frame) => { mailbox.ingestEvent(app, frame); },
  resolveManagedSocket: name => managed.resolveSocket(name),
  managedWorkspaceToken: name => managed.workspaceToken(name),
  workspaceAuth: workspaceToken ? { origins: [
    new URL(process.env.OCTOPUS_GIT_BASE_URL ?? 'http://127.0.0.1:8789').origin,
    new URL(process.env.OCTOPUS_SSH_BASE_URL ?? 'http://127.0.0.1:8790').origin,
  ], token: workspaceToken } : undefined,
  ensureWorkspace(caller) {
    const worker = locateAgent(store, caller);
    const record = store.getAgent(caller);
    if (worker?.role !== 'worker' || !record || record.stopped_at) throw new CmdError('FORBIDDEN', '此连接器需要有效的本机 worker 工作区');
    return desktops.ensureWorkerWorkspace(worker);
  },
});
const connectors = createConnectors([
  { program: http, source: 'builtin' },
  { program: createMcpConnector({ read: credentialReader(store, secrets, ['token', 'headers']), refresher: credentialRefresher }), source: 'builtin' },
]);
// daemon 里注册的 cmd 只在 app.list 执行时取，那时 daemon 已建好。
const artifacts = join(dir, 'artifacts');
// 服务目录按容器引擎的状态列出内置浏览器（第 8.5 节）。
const browser = createBrowser({ store, artifacts, log: logs, emitAsset: channel => { daemon.emitAsset(channel); }, emit: event => { daemon.emitBrowserEngine(event); }, container: createBrowserContainers({ instance: dir, database: store.instanceId }) });
const apps = createApps({ store, connectors, managedConnectors: managed, peerSummary: name => peer.summary(name), peerDiscover: (name, signal) => peer.discover(name, signal), projectOptions: { peer: (app, project, signal) => peer.projectOptions(app.name, project, signal) }, cmds: () => daemon.cmds(), browserEngineStatus: browser.engineStatus, turnChains: turns.chains });
const mailbox = createMailbox({ store, turns, approvalRoute: (...args) => peer.approvalRoute(...args), peerSummary: name => peer.summary(name), peerDiscover: (name, signal) => peer.discover(name, signal), peerSeedEventCursor: (name, project, signal) => peer.seedEventCursor(name, project, signal), redact: redactCredentialArgs(secrets), readOnly: apps.readOnly, resolveTarget: apps.resolveTarget, resolveConnectionChannel: id => shell.channelOf(id), scheduleError: (message, project) => logs.write('error', 'schedules', message, project) });
const onMcpCall = process.env.OCTOPUS_MCP_TRACE === '1' ? (call: McpCall) => console.log(`mcp-call ${JSON.stringify(call)}`) : undefined;
const auth = createAuth({ passwords, store });
const providers = openProviders(dir);
const modelProxy = createModelProxy({ repository: providers.repository, keys: providers.keys, providerOf: turns.provider, failureFor: turns.proxyFailure });
const uiBridge = createUiBridge();
const readPeerSecret = credentialReader(store, secrets, ['token']);
const resolveMaxUploadBytes = () => getMaxUploadBytes(store);
const peer = createPeer({ store, mailbox, artifacts, readSecret: ref => readPeerSecret(ref).secret,
  cancelWork: channel => runner.cancelChannelWork(channel), report: () => logs.write('error', 'peer', '节点协作处理失败'),
  emitChannelUpdated: channel => { daemon.emitChannelUpdated(channel); },
  maxArtifactSize: () => Math.max(DEFAULT_MAX_UPLOAD_BYTES, resolveMaxUploadBytes()),
});
const daemon = createDaemon({
  auth, mailbox, web, turns, assets: { store, root: artifacts }, maxUploadBytes: resolveMaxUploadBytes, revealCredential: id => revealCredential(store, secrets, id), onMcpCall, peer, log: logs, dynamic: apps.dynamic, enabled: apps.enabled, disabledReason: apps.disabledReason, visible: apps.visible, discoverScope: apps.discoverScope, version: apps.version, modelProxy, uiBridge, uiStore: store,
  vnc: id => browser.vnc(id),
  onAgentTool: (address, summary) => runner.tool(address, summary),
  onSocketOpen: (caller, send) => {
    for (const frame of runner.streamSnapshots(caller)) send(frame);
  },
});
registerUserCmds(daemon.register, auth, store, { onSessionRevoked: () => daemon.sockets.sweep(), commandPolicy: daemon.commandPolicy });
registerUiCopilotCmds(daemon.register, { store, mailbox, bridge: uiBridge, turns });
registerCanvasCmds(daemon.register, { store, mailbox, emitCanvas: daemon.emitCanvas, uiBridge });
const models = openAgentModels(dir, providers);
const config = openAgentConfig(dir, models, store);
daemon.registerSettingsCatalog();
registerCredentialCmds(daemon.register, { store, secrets, mailbox, refresher: credentialRefresher, onCredentialChange: names => names.forEach(name => bindingChanged(name)) });
registerArtifactCmds(daemon.register, store, artifacts, desktops, { emit: daemon.emitAsset });
const shell = createShell({ store, desktops, onOutput: (address, line) => runner.output(address, line), onChange: daemon.emitConn });
shell.register(daemon.register);
registerFsCmds(daemon.register, store, desktops);
let agentUrl = '';
const hostRuntime = { stateDir: dir, sessions: store.providerSessions };
const claude = createHostClaudeRuntime({ ...hostRuntime, providers: providers.repository });
const hostBinary = (runtime: 'codex' | 'agy') => (id: string) => {
  const binary = providers.repository.get(id)?.cli_path ?? resolveHostBinary(runtime);
  if (!binary) throw new Error(`宿主机未安装 ${runtime} CLI`);
  return binary;
};
const codex = createHostCodexRuntime({ ...hostRuntime, binary: hostBinary('codex') });
const agy = createHostAgyRuntime({ ...hostRuntime, binary: hostBinary('agy') });
const openai = createNativeOpenAiRuntime({
  providers, agentTools: daemon.agentTools, history: store.nativeOpenAiHistory, log: logs,
  abandonCalls: address => store.abandonCalls(new Date().toISOString(), mailbox.readOnly, address),
});
const runner = createRunner({
  store, mailbox, daemon, turns, models, providers: providers.repository, config, shell, apps, url: () => agentUrl, log: logs, runtimes: { codex, agy, claude, openai },
  completePeerRun: (caller, channel, result, at) => peer.completeRun(caller, channel, result, [], { at, deferNotify: true }),
  onPresenceClear: info => {
    uiBridge.clearPresence({
      ...info,
      visible: userId => mailbox.canRead(userId, info.channel_id),
    });
  },
});
const clearRecoveredPauses = () => {
  if (runner.clearRecoveredNoModelPauses().length) daemon.emitAlert();
};
registerRoleCmds(daemon.register, config, { onChanged: clearRecoveredPauses });
registerSkillCmds(daemon.register, store, {
  emitSkillsUpdated: daemon.emitSkillsUpdated,
  emitProjectSkillsUpdated: daemon.emitProjectSkillsUpdated,
});
registerManageCmds(daemon.register, store, desktops, config, daemon.sockets, { apps, mailbox, shell, browser, daemon, turns: runner, artifacts, commandPolicy: daemon.commandPolicy });
registerAccountCmds(daemon.register, providers, claudeCheckRunner(), {
  store,
  config,
  triggeredByForCaller: caller => turns.triggeredBy(caller) ?? store.openTurn(caller)?.triggered_by ?? null,
  references(id) {
    const prefix = `${id}/`;
    const activeAgents = store.listChannels().flatMap(ch => store.listAgents(ch.id)
      .filter(a => !a.stopped_at && a.model?.startsWith(prefix))
      .map(a => `Agent ${a.address}`));
    return [...new Set([...config.providerReferences(id), ...activeAgents, ...runner.activeProviderRefs(id)])];
  },
  onDelete(id) {
    store.providerSessions.deleteByProvider(id);
    store.nativeOpenAiHistory.deleteByProvider(id);
  },
  onModelsChanged: clearRecoveredPauses,
});
registerHostDiscoveryCmd(daemon.register, providers, { onDiscovered: clearRecoveredPauses });
browser.register(daemon.register, { apps });
registerGrantTokenCmds(daemon.register, openConductorAuth(dir));
registerNodeTokenCmds(daemon.register, store);
function bindingChanged(name: string, previousGrant?: string) {
  peer.bindingChanged(name, previousGrant);
}
peer.register(daemon.register);
registerEventCmds(daemon.register, store, {
  onEvent: event => mailbox.schedules.receive(event),
  beforeProjectSubscribe: (project, signal) => peer.seedProjectEventCursors(project, signal),
  triggeredByForCaller: caller => turns.triggeredBy(caller) ?? store.openTurn(caller)?.triggered_by ?? null,
});
registerLogCmds(daemon.register, logs, store, undefined, {
  emitAlert: () => daemon.emitAlert(),
  triggeredByForCaller: caller => turns.triggeredBy(caller) ?? store.openTurn(caller)?.triggered_by ?? null,
});
registerSystemCmds(daemon.register, { version: process.env.OCTOPUS_VERSION || null, started_at }, { store, getMaxUploadBytes: resolveMaxUploadBytes });
runner.register(daemon.register);
registerWorkerCmds(daemon.register, { store, mailbox, models, providers: providers.repository, config, desktops, shell, browser, daemon, apps, turns: runner });
apps.register(daemon.register, mailbox, bindingChanged, projects => daemon.sockets.push(
  JSON.stringify({ type: 'channel.apps_updated' }),
  caller => store.isOwner(caller) || (store.isActiveUser(caller) && (
    projects === 'all' || projects.some(pid => store.canUserSeeProject(caller, pid))
  )),
));
registerFetchApp(daemon.register, store);
registerConnectors(daemon.register, { connectors, apps, store, mailbox, cmds: daemon.cmds, managed });
const { server } = daemon;
let scheduleTimer: ReturnType<typeof setInterval> | undefined;
function tickSchedules() {
  try {
    mailbox.schedules.tick();
  } catch {
    logs.write('error', 'schedules', '计划调度失败');
  }
}
// 关闭要等容器停完，期间再收到信号（连按两次 Ctrl-C）不再关一次。
let stopping = false;
server.listen(port, host, () => {
  const address = server.address();
  if (!address || typeof address === 'string') return;
  const listening = `Octopus daemon http://${host.includes(':') ? `[${host}]` : host}:${address.port}`;
  console.log(listening);
  logs.write('info', 'daemon', `已启动：${listening}`);
  agentUrl = `http://127.0.0.1:${address.port}/mcp`;
  peer.start();
  const runnerStarted = runner.start();
  tickSchedules();
  scheduleTimer = setInterval(tickSchedules, 15_000).unref();
  void discoverHostProviders(providers, { trigger: 'startup' })
    .catch(() => logs.write('warn', 'daemon', '宿主机 CLI 发现失败'))
    .then(async () => {
      await runnerStarted;
      if (!stopping) clearRecoveredPauses();
    });
  // 退役旧浏览器服务，Docker 恢复后再回收遗留容器。
  void browser.startup();
  void managed.restoreRunning().catch(error => {
    const reason = error instanceof Error ? error.message : String(error);
    logs.write('error', 'managed-connectors', `启动自动恢复官方连接器异常：${redactLogMessage(reason)}`);
  });
  http.followEvents(apps.eventPeers);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    managed.beginShutdown();
    clearInterval(scheduleTimer);
    peer.stop();
    await runner.stop();
    shell.stop();
    desktops.close();
    await browser.stopAll();
    await managed.stopAll();
    daemon.sockets.closeAll();
    await http.close();
    server.close(() => store.close());
  });
}
