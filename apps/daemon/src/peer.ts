import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentAddress, locateAgent, parseAgent, RESTRICTED_TRIGGERER } from './address.ts';
import { artifactPath, attachmentView, DEFAULT_MAX_UPLOAD_BYTES, getMaxUploadBytes } from './artifact.ts';
import { PEER_CONNECTOR } from './connector.ts';
import { connectorEvent, distributeEvent, eventName, systemTypes } from './events.ts';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import type { NodeAccessToken } from './node-tokens.ts';
import { activePeerRun, peerState, type PeerRun } from './peer-store.ts';
import { PEER_MAX_FRAME, PEER_WS, PeerError, peerOffline, peerRpc, type PeerRpc } from './peer-rpc.ts';
import type { App, Channel, Store } from './store.ts';

const alias = z.string().max(64).regex(/^[a-z][a-z0-9-]*$/).refine(value => value !== 'local');
const id = z.uuid();
const text = z.string().min(1).max(64_000);
const resultText = z.string().max(64_000);
const key = z.string().min(1).max(200);
const scope = z.object({ project: key });
const runInput = scope.extend({ delegation_id: id });
const delegateInput = runInput.extend({ from: key, from_channel_name: z.string().max(128).optional(), body: text, request_id: key, chain_id: id, hops: z.literal(1), restricted: z.boolean().optional() });
const discovery = z.object({
  node_id: z.string().min(1),
  capabilities: z.array(z.string()).optional(),
  projects: z.array(z.object({
    id: key, name: key, apps: z.array(key), events: z.array(key),
    event_cursor: z.int().nonnegative().optional(),
  })),
});
const approvalRequest = z.object({ id: z.int().positive(), cmd: key, reason: key });
const runView = z.object({ delegation_id: id, run_id: id, state: peerState, result: resultText.optional(), artifacts: z.array(key).optional(), approvals: z.array(approvalRequest).optional() });
const decisions = z.enum(['approve', 'reject']);
const decisionInput = runInput.extend({ id: z.int().positive(), decision: decisions, signature: z.string().regex(/^[a-f0-9]{64}$/) });
const sign = (secret: string, input: Omit<z.infer<typeof decisionInput>, 'signature'>) => createHmac('sha256', secret)
  .update(JSON.stringify([input.project, input.delegation_id, input.id, input.decision])).digest('hex');
const eventPage = z.object({ next: z.int().nonnegative(), events: z.array(connectorEvent.pick({ payload: true }).extend({ id, type: eventName, origin_node: z.literal('local'), restricted: z.boolean().optional() })) });
const artifactInput = scope.extend({ ref: key });
const chunkSize = 48 * 1024;
type ArtifactInfo = { size: number; mime: string; name: string };
const artifactInfoSchema = (maxSize: number) => z.object({ size: z.int().min(0).max(maxSize), mime: z.string().max(120), name: z.string().max(1024) });
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw invalid();
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PEER_MAX_FRAME) { await reader.cancel(); throw invalid(); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}
const readMethods = new Set(['discover', 'events.subscribe', 'status', 'events', 'artifact.info', 'artifact.chunk', 'artifact']);
const invalid = () => new PeerError(400, 'INVALID_ARGUMENTS', '节点请求参数无效');
const denied = () => new PeerError(403, 'FORBIDDEN', '无权访问节点项目或协作');
const unauthenticated = () => new PeerError(401, 'UNAUTHENTICATED', '节点接入未开启或令牌无效');
const missing = () => new PeerError(404, 'NOT_FOUND', '节点资源不存在');
const responseError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const CHANNEL_NAME_MAX = 64;
const PEER_LABEL_MAX = 32;
const LEGACY_COLLAB_NAME = /^collab-[0-9a-f]{24}$/;

function sanitizeChannelSegment(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\p{Cc}\p{Cf}<>"'`&/\\]+/gu, ' ')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function fitLength(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end).replace(/-+$/g, '') || value.slice(0, end);
}

function collabChannelName(
  store: Store,
  project: string,
  channelId: string,
  host: string,
  hash: string,
  fromChannelName: string | undefined,
): string {
  const peerLabel = fitLength(sanitizeChannelSegment(host) || 'peer', PEER_LABEL_MAX);
  const suffix = `(${peerLabel})`;
  const baseLabel = sanitizeChannelSegment(fromChannelName) || `collab-${hash.slice(0, 8)}`;
  const taken = new Set(
    store.listChannels(project)
      .filter(c => c.id !== channelId)
      .map(c => c.name),
  );
  const candidate = (extra: string) => {
    const budget = CHANNEL_NAME_MAX - suffix.length - extra.length;
    const head = fitLength(baseLabel, Math.max(1, budget));
    return `${head}${extra}${suffix}`;
  };
  const primary = candidate('');
  if (!taken.has(primary)) return primary;
  const withHash = candidate(`-${hash.slice(0, 4)}`);
  if (!taken.has(withHash)) return withHash;
  for (let n = 2; ; n++) {
    const next = candidate(`-${hash.slice(0, 4)}-${n}`);
    if (!taken.has(next)) return next;
  }
}
const publicState = (run: PeerRun) => ({ delegation_id: run.delegation_id, run_id: run.run_id, state: run.state, result: run.result, artifacts: run.artifacts });
function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
}
function fail(response: ServerResponse, error: unknown, report: () => void) {
  if (response.headersSent) { response.destroy(); return; }
  if (!(error instanceof PeerError)) report();
  const failure = error instanceof PeerError ? error : new PeerError(502, 'PEER_FAILURE', '节点请求失败');
  json(response, failure.status, { error: { code: failure.code, message: failure.message } });
}
function json(response: ServerResponse, status: number, value: unknown, nodeId?: string) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(nodeId ? { 'x-octopus-node-id': nodeId } : {}),
  });
  response.end(JSON.stringify(value));
}
function headers(info: ArtifactInfo, nodeId?: string) {
  const mime = /^[a-z]+\/[a-z0-9.+-]+$/i.test(info.mime) && !/\b(?:html|svg\+xml|xml|javascript)$/i.test(info.mime) ? info.mime : 'application/octet-stream';
  const name = encodeURIComponent(info.name.toWellFormed()).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return { 'content-type': mime, 'content-length': info.size, 'content-disposition': `attachment; filename*=UTF-8''${name}`,
    'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', ...(nodeId ? { 'x-octopus-node-id': nodeId } : {}) };
}

type Identity = { token: NodeAccessToken; proof: string };
type Link = { rpc: PeerRpc; identity?: Identity; host?: string; gate?: string; subscriptions: Set<string>; outbound?: true; binding?: string };
type Binding = { app: App; endpoints: string[]; secret: string; revision: string };

export function createPeer({ store, mailbox, artifacts, readSecret, cancelWork, report, emitChannelUpdated, maxArtifactSize }: {
  store: Store; mailbox: Mailbox; artifacts: string;
  readSecret: (ref: { id: string; version: number }) => string | undefined;
  cancelWork: (channel: string) => void | Promise<void>;
  report: () => void;
  emitChannelUpdated?: (channel: Channel & { apps: Record<string, boolean> }) => void;
  maxArtifactSize?: () => number;
}) {
  const effectiveMaxArtifactSize = () => Math.max(DEFAULT_MAX_UPLOAD_BYTES, maxArtifactSize?.() ?? getMaxUploadBytes(store));
  const runs = store.peerRuns;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: PEER_MAX_FRAME });
  const links = new Set<Link>();
  const connecting = new Map<string, Promise<Link | undefined>>();
  const discovered = new Map<string, z.infer<typeof discovery>>();
  const verifiedEndpoints = new Map<string, { revision: string; nodeId: string }>();
  const followed = new Map<string, PeerRpc>();
  const streams = new Map<string, Set<{ controller: AbortController; project: string }>>();
  const sending = new Set<string>();
  const cancelling = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;
  let sweeping = false;
  let closed = false;
  function hasPollingWork() {
    return runs.active().some(run => !run.token_id) ||
      store.listApps().some(app => app.connector === PEER_CONNECTOR && app.enabled);
  }
  function syncPolling() {
    if (!started || closed) return;
    if (hasPollingWork()) {
      if (!timer) timer = setInterval(() => { void tick().catch(report); }, 750).unref();
    } else if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }
  const boundApp = (token: string) => store.listApps().find(app => app.connector === PEER_CONNECTOR && app.config.inbound_grant === token);
  const hasProject = (token: NodeAccessToken, project: string) => (token.projects ?? token.scope.projects).some(value => value === project || value === '*');
  function activeToken(id: string) {
    if (!store.nodeTokens.inboundEnabled()) return;
    const token = store.nodeTokens.get(id);
    if (!token.revoked_at && boundApp(id)?.enabled !== false) return token;
  }
  function identity(authorization: string | undefined): Identity {
    const secret = /^Bearer ([^\s]+)$/i.exec(authorization ?? '')?.[1];
    const verified = secret && store.nodeTokens.verify(secret);
    const token = verified && activeToken(verified.id);
    if (!token) throw unauthenticated();
    return { token, proof: digest(secret) };
  }
  function current(auth: Identity) {
    const token = activeToken(auth.token.id);
    if (!token) throw unauthenticated();
    return token;
  }
  function binding(host: string): Binding {
    const app = store.getApp(host);
    if (app?.connector !== PEER_CONNECTOR || !app.enabled || !app.credential) throw peerOffline();
    const record = store.getCredential(app.credential);
    if (!record || record.type !== 'token' || record.status === 'down') throw peerOffline();
    let secret: string | undefined;
    try { secret = readSecret({ id: record.id, version: record.version }); } catch { throw peerOffline(); }
    if (!secret) throw peerOffline();
    return { app, endpoints: parse(z.array(z.string()), app.config.endpoints), secret, revision: JSON.stringify([app.created_at, app.config, record.id, record.version]) };
  }
  function resolveTarget(host: string, project: string, channel?: string) {
    if (!store.appStates(project, channel).get(host)) {
      if (store.getApp(host)?.enabled === false) throw peerOffline();
      throw denied();
    }
    const option = store.projectOptions(project, host).target_project;
    return typeof option === 'string' ? option : project;
  }
  function findRun(token: NodeAccessToken, input: z.infer<typeof runInput>) {
    const run = runs.get(input.delegation_id);
    if (!run || run.token_id !== token.id || run.project !== input.project) throw missing();
    return run;
  }
  function accept(token: NodeAccessToken, input: z.infer<typeof delegateInput>) {
    const sender = parseAgent(input.from);
    if (!sender || sender.role !== 'main' || sender.host !== 'local') throw denied();
    const host = boundApp(token.id)?.name ?? token.id.replaceAll('_', '-');
    const incomingTriggeredBy = input.restricted ? RESTRICTED_TRIGGERER : null;
    const prior = runs.find(token.id, input.from, input.request_id);
    if (prior) {
      if (prior.project !== input.project || prior.body !== input.body || prior.chain_id !== input.chain_id || (prior.triggered_by ?? null) !== incomingTriggeredBy) throw new PeerError(409, 'CONFLICT', '委派幂等键已被使用');
      return { accepted: true, ...publicState(prior) };
    }
    if (runs.get(input.delegation_id)) throw new PeerError(409, 'CONFLICT', '委派编号已被使用');
    const created_at = new Date().toISOString();
    const hash = digest(JSON.stringify([host, sender.channel])).slice(0, 24);
    const channel = `${input.project}-collab-${hash}`;
    if (runs.forChannel(channel) || cancelling.has(channel)) throw new PeerError(409, 'CONFLICT', '此协作频道已有任务运行中');
    const { from_channel_name, restricted: _restricted, ...runData } = input;
    const { message, renamedChannel } = store.transaction(() => {
      const existing = store.getChannel(channel);
      let renamedChannel: Channel | undefined;
      if (!existing) {
        const name = collabChannelName(store, input.project, channel, host, hash, from_channel_name);
        store.addChannel({ id: channel, project: input.project, name, created_at, is_default: false, source: { kind: 'peer', peer: host, channel: sender.channel } });
      } else {
        if (existing.project !== input.project || existing.source?.channel !== sender.channel || existing.source?.kind !== 'peer') throw denied();
        if (existing.archived_at !== null) throw new PeerError(409, 'CONFLICT', '协作频道已归档，无法接收新委派');
        if (LEGACY_COLLAB_NAME.test(existing.name)) {
          const upgraded = collabChannelName(store, input.project, channel, host, hash, from_channel_name);
          if (upgraded !== existing.name) renamedChannel = store.updateChannel(channel, { name: upgraded });
        }
      }
      const row = store.insert({ project: input.project, channel, from: agentAddress('main', sender.channel, host), to: agentAddress('main', channel),
        kind: 'message', body: input.body, status: 'queued', request_id: null, chain_id: input.chain_id, peer_run_id: input.delegation_id, hops: input.hops, created_at, origin: 'node', triggered_by: incomingTriggeredBy });
      runs.save({ ...runData, run_id: randomUUID(), channel, host, message_id: row.id, token_id: token.id, state: 'running', triggered_by: incomingTriggeredBy });
      return { message: row, renamedChannel };
    });
    if (renamedChannel) emitChannelUpdated?.({ ...renamedChannel, apps: store.channelApps(channel) });
    mailbox.publish(message);
    return { accepted: true, ...publicState(runs.get(input.delegation_id)!) };
  }
  function transition(run: PeerRun, state: 'cancelled' | 'uncertain') {
    if (!activePeerRun(run)) return;
    if (!run.token_id) { syncRun(run, { ...publicState(run), state }); return; }
    store.transaction(() => {
      runs.save({ ...run, state });
      if (run.message_id !== null && run.token_id) store.update(run.message_id, { status: 'done' });
    });
    if (run.token_id) {
      store.transaction(() => mailbox.expireWhere(row => row.channel === run.channel && row.peer_run_id === run.delegation_id ? '节点协作已终止' : undefined)).after();
      const stopping = Promise.resolve(cancelWork(run.channel)).catch(report).finally(() => cancelling.delete(run.channel));
      cancelling.set(run.channel, stopping);
    }
  }
  function approvalStatus(run: PeerRun, token: NodeAccessToken) {
    const rows = activePeerRun(run) ? store.waitingCalls().filter(row => row.channel === run.channel && row.authorization === null && row.peer_run_id === run.delegation_id) : [];
    return { ...publicState(run), ...(rows.length ? { state: 'waiting_approval', ...(token.approval_policy === 'delegate' ? {
      approvals: rows.map(row => ({ id: row.id, cmd: row.cmd ?? 'approval', reason: '远端节点请求确认' })),
    } : {}) } : {}) };
  }
  async function artifact(token: NodeAccessToken, input: z.infer<typeof artifactInput>) {
    if (!hasProject(token, input.project)) throw denied();
    const found = store.getArtifact(input.ref);
    if (!found || found.project !== input.project || !store.getChannel(found.channel)) throw missing();
    let file;
    try { file = await open(artifactPath(artifacts, found.file), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (e) {
      if (e instanceof Error && 'code' in e && (e.code === 'ENOENT' || e.code === 'ELOOP')) throw missing();
      throw e;
    }
    try {
      const stat = await file.stat();
      const authorized = activeToken(token.id);
      if (!authorized) throw unauthenticated();
      if (!hasProject(authorized, input.project)) throw denied();
      if (!stat.isFile()) throw missing();
      const info = artifactInfoSchema(effectiveMaxArtifactSize()).safeParse({ size: stat.size, mime: attachmentView(found).mime, name: found.name });
      if (!info.success) throw new PeerError(413, 'ARTIFACT_TOO_LARGE', '制品超过传输限制');
      return { file, info: info.data };
    } catch (error) { await file.close(); throw error; }
  }
  async function dispatch(auth: Identity, method: string, params: unknown) {
    const token = current(auth);
    if (method === 'identity') return { node_id: store.instanceId };
    if (method === 'discover') {
      const requested = parse(scope.partial(), params).project;
      if (requested && !hasProject(token, requested)) throw denied();
      const eventCursor = store.events.last();
      return { node_id: store.instanceId, capabilities: ['restricted_delegation'], projects: store.listProjects().filter(project => hasProject(token, project.id) && (!requested || requested === project.id)).map(project => ({
        id: project.id, name: project.name, apps: [...store.appStates(project.id)].filter(([, enabled]) => enabled).map(([name]) => name),
        events: [...new Set([...systemTypes, ...store.events.localTypes(project.id)])],
        event_cursor: eventCursor,
      })) };
    }
    if (!['delegate', 'status', 'cancel', 'approval.decide', 'events', 'artifact.info', 'artifact.chunk'].includes(method)) throw missing();
    const { project } = parse(scope, params);
    if (!hasProject(token, project)) throw denied();
    if (!store.getProject(project)) throw missing();
    switch (method) {
      case 'delegate': return accept(token, parse(delegateInput, params));
      case 'status': return approvalStatus(findRun(token, parse(runInput, params)), token);
      case 'cancel': {
        const run = findRun(token, parse(runInput, params));
        transition(run, 'cancelled');
        return publicState(runs.get(run.delegation_id) ?? run);
      }
      case 'approval.decide': {
        const input = parse(decisionInput, params);
        const run = findRun(token, input);
        if (!activePeerRun(run) || token.approval_policy !== 'delegate' || !timingSafeEqual(Buffer.from(input.signature, 'hex'), Buffer.from(sign(auth.proof, input), 'hex'))) throw denied();
        const row = store.get(input.id);
        if (!row || row.channel !== run.channel || row.peer_run_id !== run.delegation_id || !mailbox.resolveExternalApproval(row.id, input.decision)) throw missing();
        return { decided: true };
      }
      case 'events': {
        const { after } = parse(scope.extend({ after: z.int().nonnegative() }), params);
        const page = store.events.localProject(project, after, 50);
        return { next: page.at(-1)?.cursor ?? after, events: page.map(event => ({
          id: event.id, type: event.type, payload: event.payload, origin_node: 'local',
          ...(event.triggered_by !== null && !store.isOwnerId(event.triggered_by) ? { restricted: true } : {}),
        })) };
      }
      case 'artifact.info': {
        const { file, info } = await artifact(token, parse(artifactInput, params));
        await file.close();
        return info;
      }
      case 'artifact.chunk': {
        const input = parse(artifactInput.extend({ offset: z.int().min(0).max(effectiveMaxArtifactSize()) }), params);
        const { file, info } = await artifact(token, input);
        try {
          const size = Math.min(chunkSize, info.size - input.offset);
          if (size <= 0) throw invalid();
          const chunk = Buffer.alloc(size);
          const { bytesRead } = await file.read(chunk, 0, size, input.offset);
          return { chunk: chunk.subarray(0, bytesRead).toString('base64') };
        } finally { await file.close(); }
      }
      default: throw missing();
    }
  }

  function pin(host: string, nodeId: string) {
    const key = `peer.identity.${host}`;
    const known = store.getMeta(key);
    if (known && known !== nodeId) throw new PeerError(409, 'CONFLICT', '节点别名已绑定其他节点');
    if (!known) store.setMeta(key, nodeId);
  }
  const remoteId = z.object({ node_id: key });
  function attach(ws: WebSocket, properties: Omit<Link, 'rpc' | 'subscriptions'>) {
    const link: Link = { ...properties, subscriptions: new Set(), rpc: peerRpc(ws, async (method, params) => {
      if (method === 'events.available' || method === 'run.updated') {
        if (!link.host || !link.binding || binding(link.host).revision !== link.binding) throw denied();
        void tick().catch(report);
        return {};
      }
      if (method === 'identity' && link.outbound) return { node_id: store.instanceId };
      if (method === 'events.subscribe') {
        if (!link.identity) throw unauthenticated();
        const project = parse(scope, params).project;
        const events = await dispatch(link.identity, 'events', params);
        if (!hasProject(current(link.identity), project)) throw denied();
        link.subscriptions.add(project);
        return events;
      }
      if (method === 'bind') {
        if (!link.outbound || !link.host || link.identity) throw denied();
        const { token, node_id } = parse(remoteId.extend({ token: key }), params);
        const reverse = identity(`Bearer ${token}`);
        if (boundApp(reverse.token.id)?.name !== link.host) throw denied();
        pin(link.host, node_id);
        link.identity = reverse;
        return { bound: true, node_id: store.instanceId };
      }
      if (!link.identity) throw unauthenticated();
      return dispatch(link.identity, method, params);
    }, report) };
    links.add(link);
    ws.once('close', code => {
      links.delete(link);
      if (code === 4401 && link.host && !closed) {
        for (const run of runs.active()) if (!run.token_id && run.host === link.host) transition(run, 'uncertain');
      }
    });
    return link;
  }
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    let auth: Identity;
    try { auth = identity(request.headers.authorization); }
    catch { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    sockets.handleUpgrade(request, socket, head, ws => {
      const app = boundApp(auth.token.id);
      const link = attach(ws, { identity: auth, gate: app?.name });
      if (!app) return;
      try {
        const config = binding(app.name);
        void link.rpc.call('bind', { token: config.secret, node_id: store.instanceId }).then(value => {
          if (ws.readyState !== WebSocket.OPEN || closed) return;
          if (binding(app.name).revision !== config.revision) return ws.close(1000);
          pin(app.name, parse(remoteId, value).node_id);
          link.host = app.name;
          link.binding = config.revision;
        }).catch(() => { /* 反向认证失败不影响已获认证的入站方向。 */ });
      } catch (error) { if (!(error instanceof PeerError)) report(); }
    });
  }
  function connected(config: Binding) {
    return [...links].find(link => link.host === config.app.name && link.binding === config.revision && link.rpc.ws.readyState === WebSocket.OPEN);
  }
  async function openSocket(config: Binding) {
    for (const endpoint of config.endpoints) {
      if (closed) return undefined;
      const url = new URL(PEER_WS, endpoint);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${config.secret}` }, handshakeTimeout: 1200, maxPayload: PEER_MAX_FRAME });
      const link = attach(ws, { host: config.app.name, outbound: true });
      try {
        await once(ws, 'open');
        const metadata = parse(remoteId, await link.rpc.call('identity', {}));
        if (closed || binding(config.app.name).revision !== config.revision) throw peerOffline();
        pin(config.app.name, metadata.node_id);
        link.binding = config.revision;
        return link;
      }
      catch { ws.terminate(); }
    }
    return undefined;
  }
  function connect(config: Binding) {
    const link = connected(config);
    if (link) return Promise.resolve(link);
    const active = connecting.get(config.app.name);
    if (active) return active;
    const opened = openSocket(config).finally(() => connecting.delete(config.app.name));
    connecting.set(config.app.name, opened);
    return opened;
  }
  async function http(config: Binding, method: string, params: object, signal?: AbortSignal) {
    let offline = peerOffline();
    const request = (endpoint: string, method: string, params: object) => {
      const timeout = AbortSignal.timeout(method === 'artifact' ? 60_000 : 2200);
      return fetch(new URL(`/node/v1/${method}`, endpoint), {
        method: 'POST', headers: { authorization: `Bearer ${config.secret}`, 'content-type': 'application/json' },
        redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout, body: JSON.stringify(params),
      });
    };
    for (const endpoint of config.endpoints) {
      if (closed || binding(config.app.name).revision !== config.revision) throw peerOffline();
      const cacheKey = `${config.app.name}\0${endpoint}`;
      const pinnedId = store.getMeta(`peer.identity.${config.app.name}`);
      const cached = verifiedEndpoints.get(cacheKey);
      const skippedProbe = method !== 'discover' && readMethods.has(method) && Boolean(pinnedId && cached && cached.revision === config.revision && cached.nodeId === pinnedId);
      if (method !== 'discover' && !skippedProbe) {
        let probe: Response;
        try { probe = await request(endpoint, 'discover', {}); }
        catch { if (signal?.aborted) throw signal.reason; continue; }
        if (probe.status === 401 || probe.status === 403) throw unauthenticated();
        if (!probe.ok) { await probe.body?.cancel(); continue; }
        const probeNodeId = parse(remoteId, await readJson(probe)).node_id;
        pin(config.app.name, probeNodeId);
        if (probe.headers.get('x-octopus-node-id') === probeNodeId) {
          verifiedEndpoints.set(cacheKey, { revision: config.revision, nodeId: probeNodeId });
        }
        if (closed || binding(config.app.name).revision !== config.revision) throw peerOffline();
      }
      let response: Response;
      try {
        response = await request(endpoint, method, params);
      } catch (error) {
        verifiedEndpoints.delete(cacheKey);
        if (signal?.aborted) throw signal.reason;
        const cause = error instanceof Error ? error.cause : undefined;
        const code = z.object({ code: z.string() }).safeParse(cause);
        if (!readMethods.has(method) && !(code.success && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'].includes(code.data.code))) {
          throw new PeerError(502, 'PEER_UNCERTAIN', '未收到节点确认');
        }
        continue;
      }
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        verifiedEndpoints.delete(cacheKey);
        if (!readMethods.has(method)) throw new PeerError(502, 'PEER_UNCERTAIN', '未收到节点确认');
        await response.body?.cancel();
        continue;
      }
      const headerNodeId = response.headers.get('x-octopus-node-id');
      if (headerNodeId) {
        try {
          pin(config.app.name, headerNodeId);
        } catch (error) {
          verifiedEndpoints.delete(cacheKey);
          await response.body?.cancel();
          throw error;
        }
      } else if (skippedProbe) {
        verifiedEndpoints.delete(cacheKey);
        let probe: Response;
        try { probe = await request(endpoint, 'discover', {}); }
        catch { await response.body?.cancel(); if (signal?.aborted) throw signal.reason; continue; }
        if (probe.status === 401 || probe.status === 403) { await response.body?.cancel(); throw unauthenticated(); }
        if (!probe.ok) { await probe.body?.cancel(); await response.body?.cancel(); continue; }
        try {
          pin(config.app.name, parse(remoteId, await readJson(probe)).node_id);
        } catch (error) {
          await response.body?.cancel();
          throw error;
        }
      }
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) verifiedEndpoints.delete(cacheKey);
        let body: unknown;
        try { body = await readJson(response); } catch { body = null; }
        const remote = responseError.safeParse(body);
        throw new PeerError(response.status, remote.success ? remote.data.error.code : 'PEER_FAILURE', '节点拒绝了请求');
      }
      if (method === 'artifact') return response;
      try {
        const value: unknown = await readJson(response);
        if (method === 'discover') {
          const nodeId = parse(remoteId, value).node_id;
          pin(config.app.name, nodeId);
          if (headerNodeId === nodeId) {
            verifiedEndpoints.set(cacheKey, { revision: config.revision, nodeId });
          }
        }
        return value;
      }
      catch (error) {
        if (error instanceof PeerError && error.status === 409) throw error;
        offline = new PeerError(502, readMethods.has(method) ? 'PEER_FAILURE' : 'PEER_UNCERTAIN', '节点响应无效');
        if (!readMethods.has(method)) throw offline;
      }
    }
    throw offline;
  }
  async function call(config: Binding, method: string, params: object, signal?: AbortSignal) {
    const link = await connect(config);
    if (closed || binding(config.app.name).revision !== config.revision) throw peerOffline();
    if (link) {
      try { return await link.rpc.call(method, params, signal); }
      catch (error) {
        if (error instanceof PeerError && error.code === 'PEER_UNCERTAIN') link.rpc.ws.terminate();
        if (!(error instanceof PeerError) || (error.code !== 'PEER_OFFLINE' && !(readMethods.has(method) && error.code === 'PEER_UNCERTAIN'))) throw error;
      }
    }
    return http(config, method, params, signal);
  }
  async function discover(host: string, signal?: AbortSignal) {
    const current = binding(host);
    const result = parse(discovery, await http(current, 'discover', {}, signal));
    discovered.set(host, result);
    return result;
  }
  function syncRun(run: PeerRun, state: z.infer<typeof runView>) {
    if (!activePeerRun(runs.get(run.delegation_id) ?? run)) return;
    if (state.delegation_id !== run.delegation_id) throw invalid();
    const next = { ...run, ...state };
    if (activePeerRun(next)) { runs.save(next); return; }
    const { message, expired } = store.transaction(() => {
      runs.save(next);
      const expired = mailbox.expireWhere(row => row.origin === 'node' && row.channel === run.channel && row.request_id?.startsWith(`${run.delegation_id}:`) ? '远端协作已终止' : undefined);
      if (!store.getChannel(run.channel)) return { expired };
      const message = store.insert({ project: store.getChannel(run.channel)?.project ?? null, channel: run.channel,
        from: agentAddress('main', run.project, run.host), to: run.from, kind: 'message', status: 'queued',
        body: JSON.stringify({ type: 'peer.result', ...publicState(next) }), origin: 'node', chain_id: run.chain_id,
        hops: run.hops + 1, created_at: new Date().toISOString(), request_id: null, triggered_by: run.triggered_by ?? null });
      return { message, expired };
    });
    expired.after();
    if (message) mailbox.publish(message);
  }
  async function refresh(run: PeerRun) {
    const config = binding(run.host);
    const channel = store.getChannel(run.channel);
    if (!channel || resolveTarget(run.host, channel.project, channel.id) !== run.project) throw denied();
    const address = { project: run.project, delegation_id: run.delegation_id };
    const state = parse(runView, await call(config, 'status', address));
    if (closed || binding(run.host).revision !== config.revision) return state;
    syncRun(run, state);
    for (const request of state.approvals ?? []) {
      const approved = mailbox.externalApproval({ channel: run.channel, from: run.from, peer: run.host,
        id: `${run.delegation_id}:${request.id}`, cmd: request.cmd, reason: request.reason });
      if (approved) {
        const decision = { ...address, id: request.id, decision: approved };
        try { await call(config, 'approval.decide', { ...decision, signature: sign(digest(config.secret), decision) }); }
        catch (error) { if (!(error instanceof PeerError && error.status === 404)) throw error; }
      }
    }
    return state;
  }
  const eventCursorKey = (host: string, project: string, remote: string, revision: string) =>
    `peer.events.${digest(JSON.stringify([host, project, remote, revision]))}`;
  async function seedEventCursor(host: string, project: string, signal?: AbortSignal) {
    let config: Binding;
    let remote: string;
    try {
      config = binding(host);
      remote = resolveTarget(host, project);
    } catch { return; }
    const cursorKey = eventCursorKey(host, project, remote, config.revision);
    const saved = store.getMeta(cursorKey);
    const alreadyFollowing =
      store.events.projectSubscriptions().some(sub => sub.enabled && sub.project_id === project) ||
      store.schedules.subscribed().some(schedule => schedule.project_id === project);
    if (alreadyFollowing && saved !== undefined) return;
    const summary = await discover(host, signal);
    const target = summary.projects.find(p => p.id === remote);
    if (target?.event_cursor === undefined) return;
    if (binding(host).revision !== config.revision || resolveTarget(host, project) !== remote) return;
    const latest = store.getMeta(cursorKey);
    if (latest === undefined || (!alreadyFollowing && target.event_cursor > Number(latest))) {
      store.setMeta(cursorKey, String(target.event_cursor));
    }
  }
  async function seedProjectEventCursors(project: string, signal?: AbortSignal) {
    const states = store.appStates(project);
    const hosts = store.projectApps(project).filter(app => states.get(app) === true && store.getApp(app)?.connector === PEER_CONNECTOR);
    if (!hosts.length) return;
    await Promise.allSettled(hosts.map(host => seedEventCursor(host, project, signal)));
  }
  async function followEvents(host: string, project: string) {
    const config = binding(host);
    const remote = resolveTarget(host, project);
    const cursorKey = eventCursorKey(host, project, remote, config.revision);
    const after = Number(store.getMeta(cursorKey) ?? 0);
    const params = { project: remote, after };
    const link = connected(config) ?? await connect(config);
    if (closed) return;
    const same = link && followed.get(cursorKey) === link.rpc;
    let result: unknown;
    try { result = same ? await link.rpc.call('events', params) : await http(config, 'events', params); }
    catch (error) {
      if (same && error instanceof PeerError && error.code === 'PEER_UNCERTAIN') { link.rpc.ws.terminate(); result = await http(config, 'events', params); }
      else if (!link || same) throw error;
      else result = await link.rpc.call('events', params);
    }
    const page = parse(eventPage, result);
    if (closed) return;
    if (link && !same && link.rpc.ws.readyState === WebSocket.OPEN) {
      await link.rpc.call('events.subscribe', { project: remote, after: page.next });
      followed.set(cursorKey, link.rpc);
    }
    if (binding(host).revision !== config.revision || resolveTarget(host, project) !== remote) return;
    store.transaction(() => {
      for (const event of page.events) {
        const written = store.events.append(event.type, event.payload, {
          project, source_app: host, origin_node: host, dedupe_key: event.id,
          triggered_by: event.restricted ? RESTRICTED_TRIGGERER : null,
          origin: { caller: `peer:${host}`, request_id: null, cause_id: null }, at: new Date().toISOString(),
        });
        if (!written.duplicate) {
          mailbox.schedules.receive(written.event);
          distributeEvent(store, written.event, () => {});
        }
      }
      store.setMeta(cursorKey, String(page.next));
    });
  }
  async function tick() {
    if (sweeping || closed) return;
    sweeping = true;
    const expected = (error: unknown) => { if (!(error instanceof PeerError)) report(); };
    try {
      const apps = store.listApps().filter(app => app.connector === PEER_CONNECTOR && app.enabled);
      const subscribed = new Set([
        ...store.events.projectSubscriptions().filter(sub => sub.enabled).map(sub => sub.project_id),
        ...store.schedules.subscribed().map(schedule => schedule.project_id),
      ]);
      await Promise.allSettled([
        ...runs.active().filter(run => !run.token_id && !sending.has(run.delegation_id)).map(run => refresh(run).catch(error => {
          if (error instanceof PeerError && [401, 403, 404].includes(error.status) && !closed) transition(run, 'uncertain');
          else expected(error);
        })),
        ...apps.flatMap(app => store.appProjects(app.name).filter(project => subscribed.has(project) && store.appStates(project).get(app.name)).map(project => followEvents(app.name, project).catch(expected))),
      ]);
    } finally {
      sweeping = false;
      syncPolling();
    }
  }
  function bindingChanged(host: string, previousGrant?: string) {
    discovered.delete(host);
    for (const k of verifiedEndpoints.keys()) {
      if (k.startsWith(`${host}\0`)) verifiedEndpoints.delete(k);
    }
    const app = store.getApp(host);
    if (!app || (app.connector === PEER_CONNECTOR && !app.enabled)) {
      const grant = app?.config.inbound_grant;
      if (previousGrant !== undefined) revoke(previousGrant);
      if (typeof grant === 'string' && grant !== previousGrant) revoke(grant);
      for (const run of runs.active()) if (!run.token_id && run.host === host) transition(run, 'uncertain');
    }
    for (const link of links) if (link.host === host || link.gate === host) link.rpc.ws.close(1000);
    syncPolling();
  }
  function restrict(token: string, removed: (project: string) => boolean) {
    for (const { controller, project } of streams.get(token) ?? []) if (removed(project)) controller.abort();
    for (const link of links) if (link.identity?.token.id === token) {
      for (const project of link.subscriptions) if (removed(project)) link.subscriptions.delete(project);
    }
    for (const run of runs.active()) if (run.token_id === token && removed(run.project)) transition(run, 'cancelled');
  }
  function revoke(token: string) {
    for (const link of links) if (link.identity?.token.id === token) link.rpc.ws.close(4401, 'Authorization revoked');
    restrict(token, () => true);
  }
  function notifyRun(run: PeerRun) {
    for (const link of links) if (link.identity?.token.id === run.token_id) link.rpc.notify('run.updated', { delegation_id: run.delegation_id });
  }
  mailbox.onApproval(change => {
    if (closed || !change.channel) return;
    const run = runs.forChannel(change.channel);
    if (run && store.get(change.id)?.peer_run_id === run.delegation_id) notifyRun(run);
  });
  store.events.onPublish(() => {
    if (closed) return;
    for (const link of links) {
      if (!link.identity || !link.subscriptions.size) continue;
      let token: NodeAccessToken;
      try { token = current(link.identity); } catch { continue; }
      for (const project of link.subscriptions) {
        if (hasProject(token, project)) link.rpc.notify('events.available', { project });
      }
    }
  });
  mailbox.subscribe(message => {
    if (closed || message.kind !== 'report' || !message.channel || message.event_type !== 'agent.paused' || message.event_object !== `agent:${agentAddress('main', message.channel)}`) return;
    const run = runs.forChannel(message.channel);
    if (run && 'body' in message && typeof message.body === 'string') {
      runs.save({ ...run, state: 'failed', result: message.body.slice(0, 64_000) });
      notifyRun(run);
    }
  });
  store.nodeTokens.onRevoke(revoke);
  store.nodeTokens.onScopeChange((id, projects) => restrict(id, project => !projects.includes('*') && !projects.includes(project)));
  store.nodeTokens.onAccessChange(() => { if (!store.nodeTokens.inboundEnabled()) for (const token of store.nodeTokens.list()) revoke(token.id); });


  function completeRun(
    caller: string,
    channel: string,
    result: string,
    attachments: readonly string[] = [],
    options?: { requestId?: string | null; at?: string; deferNotify?: boolean },
  ) {
    const agent = locateAgent(store, caller);
    const found = store.getChannel(channel);
    if (!agent || agent.role !== 'main' || agent.channel !== channel || !found || found.source?.kind !== 'peer') {
      throw new CmdError('INVALID_ARGUMENTS', '只能在跨节点协作频道中调用 peer.complete');
    }
    const existing = runs.forChannel(channel);
    if (!existing || !activePeerRun(existing)) {
      throw new CmdError('NOT_FOUND', '当前协作频道没有进行中的远端委派任务');
    }
    const refs = [...new Set(attachments)];
    const finalResult = result.trim().slice(0, 64_000);
    if (!finalResult && refs.length === 0) {
      throw new CmdError('INVALID_ARGUMENTS', '须提供结果正文或附件');
    }
    const completed = store.transaction(() => {
      const current = runs.forChannel(channel);
      if (!current || !activePeerRun(current) || current.delegation_id !== existing.delegation_id) {
        throw new CmdError('NOT_FOUND', '当前协作频道没有进行中的远端委派任务');
      }
      for (const ref of refs) {
        const artifact = store.getArtifact(ref);
        if (!artifact || artifact.project !== found.project || artifact.channel !== found.id) {
          throw new CmdError('INVALID_ARGUMENTS', `附件不存在：${ref}`);
        }
      }
      const row = store.insert({
        project: found.project,
        channel: found.id,
        from: caller,
        to: current.from,
        kind: 'message',
        body: finalResult,
        status: 'done',
        request_id: options?.requestId ?? null,
        chain_id: current.chain_id,
        peer_run_id: current.delegation_id,
        hops: 1,
        created_at: options?.at ?? new Date().toISOString(),
        origin: 'main',
        attachments: refs.length ? refs : null,
      });
      for (const ref of refs) store.bindArtifact(ref, row.id);
      const next: PeerRun = { ...current, state: 'completed', result: finalResult, artifacts: refs };
      runs.save(next);
      return next;
    });
    const notify = () => {
      if (!closed) notifyRun(completed);
    };
    if (!options?.deferNotify) queueMicrotask(notify);
    return { view: publicState(completed), notify };
  }

  return {
    bindingChanged, upgrade, discover, seedEventCursor, seedProjectEventCursors,
    async projectOptions(host: string, project: string, signal?: AbortSignal) {
      try {
        const summary = await discover(host, signal);
        return { projects: summary.projects.map(remote => ({ value: remote.id, label: remote.name, recommended: remote.id === project })) };
      } catch (error) {
        if (!(error instanceof PeerError)) throw error;
        throw new CmdError('EXECUTION_FAILED', error.message);
      }
    },
    completeRun,
    summary: (host: string) => discovered.get(host) ?? null,
    isPolling: () => timer !== undefined,
    maxArtifactSize: effectiveMaxArtifactSize,
    start() {
      started = true;
      for (const run of runs.active()) transition(run, 'uncertain');
      syncPolling();
    },
    stop() {
      started = false;
      closed = true;
      clearInterval(timer);
      timer = undefined;
      for (const active of streams.values()) for (const { controller } of active) controller.abort();
      for (const link of links) link.rpc.ws.terminate();
      sockets.close();
    },
    approvalRoute(channel: string, peerRunId?: string | null) {
      const run = runs.forChannel(channel);
      if (!run || !activePeerRun(run)) return;
      if (peerRunId !== undefined && run.delegation_id !== peerRunId) return;
      const token = run.token_id ? activeToken(run.token_id) : undefined;
      if (token && hasProject(token, run.project)) return token.approval_policy;
    },
    authorized: (header: string | undefined) => { try { identity(header); return true; } catch { return false; } },
    async http(method: string, authorization: string | undefined, params: unknown, response: ServerResponse) {
      try {
        const auth = identity(authorization);
        if (method === 'artifact') {
          const input = parse(artifactInput, params);
          const { file, info } = await artifact(auth.token, input);
          const stream = { controller: new AbortController(), project: input.project };
          const active = streams.get(auth.token.id) ?? new Set<typeof stream>();
          streams.set(auth.token.id, active);
          active.add(stream);
          try {
            response.writeHead(200, headers(info, store.instanceId));
            await pipeline(file.createReadStream({ start: 0, ...(info.size ? { end: info.size - 1 } : {}) }), response, { signal: stream.controller.signal });
          } finally { active.delete(stream); if (!active.size) streams.delete(auth.token.id); }
        } else json(response, 200, await dispatch(auth, method, params), store.instanceId);
      } catch (error) { fail(response, error, report); }
    },
    async proxy(host: string, ref: string, runId: string, caller: string, response: ServerResponse) {
      try {
        const run = runs.get(runId);
        if (!run || run.host !== host || run.token_id || !run.artifacts?.includes(ref) || !mailbox.canRead(caller, run.channel)) throw missing();
        const app = binding(host);
        const local = store.getChannel(run.channel);
        if (!local || resolveTarget(host, local.project, local.id) !== run.project) throw denied();
        const params = { project: run.project, ref };
        const abort = new AbortController();
        response.once('close', () => abort.abort());
        const link = await connect(app);
        if (link) {
          const info = parse(artifactInfoSchema(effectiveMaxArtifactSize()), await link.rpc.call('artifact.info', params, abort.signal));
          response.writeHead(200, headers(info));
          for (let offset = 0; offset < info.size;) {
            if (binding(host).revision !== app.revision) throw peerOffline();
            const { chunk } = parse(z.object({ chunk: z.base64().max(chunkSize * 2) }), await link.rpc.call('artifact.chunk', { ...params, offset }, abort.signal));
            const bytes = Buffer.from(chunk, 'base64');
            if (!bytes.length || bytes.length > Math.min(chunkSize, info.size - offset)) throw invalid();
            offset += bytes.length;
            if (!response.write(bytes)) await once(response, 'drain', { signal: abort.signal });
          }
          response.end();
        } else {
          const remote = await http(app, 'artifact', params, abort.signal);
          if (!(remote instanceof Response) || !remote.body) throw peerOffline();
          const body = remote.body;
          const size = Number(remote.headers.get('content-length') ?? -1);
          const disposition = remote.headers.get('content-disposition')?.match(/^attachment; filename\*=UTF-8''([a-z0-9.%_!~*-]+)$/i);
          const info = parse(artifactInfoSchema(effectiveMaxArtifactSize()), { size, mime: remote.headers.get('content-type') ?? '', name: disposition ? decodeURIComponent(disposition[1]) : 'artifact' });
          response.writeHead(200, headers(info));
          async function* limited() {
            let remaining = size;
            for await (const chunk of body) {
              remaining -= chunk.byteLength;
              if (remaining < 0 || binding(host).revision !== app.revision) throw peerOffline();
              yield chunk;
            }
            if (remaining !== 0) throw peerOffline();
          }
          await pipeline(limited(), response, { signal: abort.signal });
        }
      } catch (error) { fail(response, error instanceof PeerError && (error.code === 'PEER_UNCERTAIN' || error.status === 401) ? peerOffline() : error, report); }
    },
    register(add: Register) {
      const details = (caller: string) => {
        const agent = locateAgent(store, caller);
        if (!agent) return {};
        return { peers: [...store.appStates(agent.project, agent.channel)].flatMap(([host, enabled]) => {
          if (!enabled || store.getApp(host)?.connector !== PEER_CONNECTOR) return [];
          const target = resolveTarget(host, agent.project, agent.channel);
          return [{ host, target_project: target, capabilities: discovered.get(host)?.projects.find(project => project.id === target) ?? null }];
        }) };
      };
      const handle = async <T>(action: () => Promise<T>) => {
        try { return await action(); }
        catch (error) {
          if (!(error instanceof PeerError)) throw error;
          const code = error.status === 403 || error.status === 401 ? 'FORBIDDEN' : error.status === 409 ? 'CONFLICT' : error.status === 404 ? 'NOT_FOUND' : error.status === 400 ? 'INVALID_ARGUMENTS' : 'EXECUTION_FAILED';
          throw new CmdError(code, error.message, { uncertain: error.code === 'PEER_UNCERTAIN' });
        }
      };
      add({ name: 'peer.delegate', description: '委派一个任务给对端项目的 main。须提供 request_id。', roles: ['main'], risk: 'internal', details,
        schema: z.strictObject({ host: alias, body: text, chain_id: id.optional() }),
        execute({ host, body, chain_id }, { caller, request_id, signal }) {
          return handle(async () => {
            const agent = locateAgent(store, caller);
            if (!request_id) throw invalid();
            const sourceChannel = agent ? store.getChannel(agent.channel) : undefined;
            if (!agent || sourceChannel?.source?.kind === 'peer') throw denied();
            const project = resolveTarget(host, agent.project, agent.channel);
            const triggered_by = mailbox.triggeredBy?.(caller) ?? store.openTurn(caller)?.triggered_by ?? null;
            const restricted = triggered_by !== null && !store.isOwnerId(triggered_by);
            const prior = runs.find(null, caller, request_id);
            if (prior) {
              const priorRestricted = prior.triggered_by != null && !store.isOwnerId(prior.triggered_by);
              if (prior.host !== host || prior.project !== project || prior.body !== body || (chain_id && prior.chain_id !== chain_id) || priorRestricted !== restricted) throw new PeerError(409, 'CONFLICT', '委派幂等键已被使用');
              return { accepted: prior.run_id !== prior.delegation_id, ...publicState(prior) };
            }
            const config = binding(host);
            const chain = mailbox.currentChain(caller, chain_id);
            if (chain && store.chain(chain).some(row => row.origin === 'node' && row.hops === 1 && row.to === caller)) throw denied();
            if (restricted) {
              const info = discovered.get(host) ?? await discover(host, signal);
              if (!info.capabilities?.includes('restricted_delegation')) {
                throw new PeerError(403, 'FORBIDDEN', '对端节点版本过旧，不支持受限成员跨节点委派');
              }
            }
            const delegation_id = randomUUID();
            const run: PeerRun = { delegation_id, run_id: delegation_id, project, body, from: caller, host, request_id, chain_id: chain ?? randomUUID(), hops: 1,
              state: 'running', token_id: null, message_id: null, channel: agent.channel, triggered_by };
            runs.save(run);
            syncPolling();
            sending.add(delegation_id);
            try {
              const from_channel_name = sourceChannel?.name;
              const reply = await call(config, 'delegate', { delegation_id, project, body, from: caller, ...(from_channel_name ? { from_channel_name } : {}), request_id, chain_id: run.chain_id, hops: 1, ...(restricted ? { restricted: true } : {}) }, signal);
              const state = runView.extend({ accepted: z.literal(true) }).safeParse(reply);
              if (!state.success || state.data.delegation_id !== delegation_id) throw new PeerError(502, 'PEER_UNCERTAIN', '节点确认响应无效');
              syncRun(run, state.data);
              return state.data;
            } catch (error) {
              runs.save({ ...run, state: error instanceof PeerError && (error.status < 500 || error.code === 'PEER_OFFLINE') ? 'failed' : 'uncertain' });
              throw error;
            } finally { sending.delete(delegation_id); }
          });
        },
      });
      for (const method of ['status', 'cancel'] as const) add({
        name: `peer.${method}`, description: method === 'status' ? '查看委派状态。' : '取消正在运行的委派。', roles: ['main'], risk: method === 'status' ? 'read' : 'internal', details,
        schema: z.strictObject({ host: alias, delegation_id: id }),
        execute({ host, delegation_id }, { caller, signal }) {
          return handle(async () => {
            const run = runs.get(delegation_id);
            if (!run || run.host !== host || run.from !== caller || run.token_id) throw missing();
            if (!activePeerRun(run)) return publicState(run);
            if (method === 'status') return refresh(run);
            const state = parse(runView, await call(binding(host), method, { project: run.project, delegation_id }, signal));
            syncRun(run, state);
            return state;
          });
        },
      });
      add({
        name: 'peer.complete',
        description: '在跨节点协作频道中结束当前正在运行的远端委派任务，将最终结果与产物回传给发起节点。',
        roles: ['main'],
        risk: 'internal',
        schema: z.strictObject({
          result: resultText,
          attachments: z.array(key).max(10).optional(),
        }),
        execute({ result, attachments }, { caller, request_id }) {
          const agent = locateAgent(store, caller);
          if (!agent) throw new CmdError('INVALID_ARGUMENTS', '只能在跨节点协作频道中调用 peer.complete');
          return completeRun(caller, agent.channel, result, attachments ?? [], { requestId: request_id ?? null }).view;
        },
      });
    },
  };
}
export type Peer = ReturnType<typeof createPeer>;
