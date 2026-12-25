// artifact.save/get/list/delete：任务产物。调用不选目标，后端是 daemon 配置的本机目录，Agent 不知道它在哪。见 docs/design.md 第 4.5、6、8 节。
// M1 第 7 步先内置在 daemon 里，独立运行等第 6 步的程序协议。
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { agentOf, callerOf, parseCanvas, type Agent } from './address.ts';
import type { Desktops } from './desktop.ts';
import type { Register } from './index.ts';
import type { Mailbox } from './mailbox.ts';
import { ensurePrivateDir } from './state.ts';
import type { Artifact, Store } from './store.ts';
import { ensureActive } from './worker.ts';

export const MAX_ARTIFACT_BYTES = 512 * 1024;

const text = z.string().trim().min(1);
const encoding = z.enum(['utf8', 'base64']);

// 对外不暴露后端里的文件名。
function view({ ref, project, channel, name, size, saved_by, saved_at }: Artifact) {
  return { ref, project, channel, name, size, saved_by, saved_at };
}

export const MIN_UPLOAD_MB = 1;
export const DEFAULT_MAX_UPLOAD_MB = 100;
export const MAX_UPLOAD_MB_CAP = 1024;
export const MIN_UPLOAD_BYTES = MIN_UPLOAD_MB * 1024 * 1024;
export const DEFAULT_MAX_UPLOAD_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024;
export const MAX_UPLOAD_BYTES_CAP = MAX_UPLOAD_MB_CAP * 1024 * 1024;
export const MAX_UPLOAD_BYTES = DEFAULT_MAX_UPLOAD_BYTES;
export const MAX_INLINE_ARTIFACT_GET_BYTES = 10 * 1024 * 1024;
export const UPLOAD_LIMIT_META_KEY = 'system.max_upload_bytes';

export function clampUploadBytes(bytes: number): number {
  return Math.min(MAX_UPLOAD_BYTES_CAP, Math.max(MIN_UPLOAD_BYTES, Math.round(bytes)));
}

export function parseMaxUploadBytes(raw: string | number | null | undefined, unit: 'bytes' | 'mb' = 'bytes'): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const textVal = typeof raw === 'string' ? raw.trim() : String(raw);
  if (!textVal) return undefined;
  const num = Number(textVal);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const bytes = unit === 'mb' ? num * 1024 * 1024 : num;
  return clampUploadBytes(bytes);
}

export function resolveMaxUploadBytes(env: NodeJS.ProcessEnv = process.env, stored?: string | number | null): number {
  const fromStore = parseMaxUploadBytes(stored, 'bytes');
  if (fromStore !== undefined) return fromStore;
  const fromMb = parseMaxUploadBytes(env.OCTOPUS_MAX_UPLOAD_MB, 'mb');
  if (fromMb !== undefined) return fromMb;
  const fromBytes = parseMaxUploadBytes(env.OCTOPUS_MAX_UPLOAD_BYTES, 'bytes');
  if (fromBytes !== undefined) return fromBytes;
  return DEFAULT_MAX_UPLOAD_BYTES;
}

export function getMaxUploadBytes(store?: Pick<Store, 'getMeta'>, env: NodeJS.ProcessEnv = process.env): number {
  return resolveMaxUploadBytes(env, store?.getMeta(UPLOAD_LIMIT_META_KEY));
}

export function setMaxUploadMb(store: Pick<Store, 'setMeta'>, mb: number): number {
  if (!Number.isInteger(mb) || mb < MIN_UPLOAD_MB || mb > MAX_UPLOAD_MB_CAP) {
    throw new CmdError('INVALID_ARGUMENTS', `上传上限须为 ${MIN_UPLOAD_MB} 到 ${MAX_UPLOAD_MB_CAP} MiB 的整数`);
  }
  const bytes = mb * 1024 * 1024;
  store.setMeta(UPLOAD_LIMIT_META_KEY, String(bytes));
  return bytes;
}

export function formatUploadLimit(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (Number.isInteger(mib)) return `${mib} MiB`;
  if (mib >= 1) return `${Number(mib.toFixed(1))} MiB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}
// 可内联展示的类型：位图预览，webm/mp4 视频（聊天控制栏录屏）用 <video> 播放；其余一律按二进制强制下载。
const inlineMime = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
  ['.webm', 'video/webm'], ['.mp4', 'video/mp4'],
]);
const binary = 'application/octet-stream';

export function safeMime(name: string, declared?: string | null) {
  const mime = inlineMime.get(extname(name).toLowerCase());
  const type = declared?.split(';')[0].trim().toLowerCase();
  return mime && (!type || type === binary || type === mime) ? mime : binary;
}

export function attachmentView({ ref, name, mime, size, source }: Artifact) {
  const safe = mime === binary ? binary : safeMime(name, mime);
  const kind = safe === binary ? 'file' as const : safe.startsWith('video/') ? 'video' as const : 'image' as const;
  return { ref, name, mime: safe, size, kind, source };
}

export function messageAttachments(store: Store, row: { attachments: string[] | null; project: string | null; channel: string | null }) {
  return (row.attachments ?? []).flatMap(ref => {
    const artifact = store.getArtifact(ref);
    return artifact && artifact.project === row.project && artifact.channel === row.channel ? [attachmentView(artifact)] : [];
  });
}

export function resourceChannel(store: Pick<Store, 'getChannel' | 'getProject'>, channel: string) {
  const found = store.getChannel(channel);
  return found && store.getProject(found.project) ? found : undefined;
}

export function artifactPath(root: string, file: string) {
  if (!/^(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(file)) throw new Error('产物存储文件名无效');
  return join(root, file);
}

function sanitizeUploadName(name: string) {
  return Array.from(name.replace(/[\\/\p{Cc}]/gu, '').trim().toWellFormed()).slice(0, 255).join('') || 'file';
}

export function saveUpload(store: Store, root: string, channel: { id: string; project: string }, name: string, data: Buffer, declared?: string) {
  const clean = sanitizeUploadName(name);
  const artifact = persist(store, root, { channel: channel.id, project: channel.project, saved_by: 'user', source: 'user', name: clean, mime: safeMime(clean, declared), saved_at: new Date().toISOString() }, data);
  return { ...attachmentView(artifact), saved_at: artifact.saved_at };
}

export function saveStreamedUpload(
  store: Store,
  root: string,
  channel: { id: string; project: string },
  name: string,
  tempPath: string,
  sha256: string,
  size: number,
  declared?: string,
) {
  const clean = sanitizeUploadName(name);
  ensurePrivateDir(root);
  const target = artifactPath(root, sha256);
  let existed = false;
  try {
    linkSync(tempPath, target);
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'EEXIST') {
      existed = true;
    } else {
      rmSync(tempPath, { force: true });
      throw e;
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
  const suffix = randomBytes(8).toString('hex');
  const artifact: Artifact = {
    ref: `artifact:${clean}/${suffix}`,
    file: sha256,
    project: channel.project,
    channel: channel.id,
    name: clean,
    size,
    saved_by: 'user',
    saved_at: new Date().toISOString(),
    source: 'user',
    mime: safeMime(clean, declared),
    message_id: null,
  };
  try {
    store.addArtifact(artifact);
  } catch (error) {
    if (!existed && store.countArtifactsByFile(sha256) === 0) rmSync(target, { force: true });
    throw error;
  }
  return { ...attachmentView(artifact), saved_at: artifact.saved_at };
}

function persist(store: Store, root: string, fields: Omit<Artifact, 'ref' | 'file' | 'size' | 'message_id'>, data: Buffer): Artifact {
  const file = randomBytes(8).toString('hex');
  ensurePrivateDir(root);
  const path = artifactPath(root, file);
  writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
  const artifact = { ...fields, ref: `artifact:${fields.name}/${file}`, file, size: data.length, message_id: null };
  try {
    store.addArtifact(artifact);
  } catch (error) {
    rmSync(path);
    throw error;
  }
  return artifact;
}

export function saveArtifact(store: Store, root: string, agent: Agent, name: string, data: Buffer, savedAt: Date) {
  return view(persist(store, root, { project: agent.project, channel: agent.channel, name, saved_by: agent.address, saved_at: savedAt.toISOString(), source: 'agent', mime: safeMime(name) }, data));
}

export function registerAssetList(add: Register, store: Store, mailbox?: Pick<Mailbox, 'canRead'>) {
  add({
    name: 'asset.list', description: '检索频道或项目资源，最新的在前。', roles: ['user'], risk: 'read',
    schema: z.strictObject({
      channel: text.optional(),
      project: text.optional(),
      kind: z.enum(['all', 'canvas', 'image', 'file', 'link']).optional(),
      q: z.string().optional(),
      limit: z.int().min(1).max(100).optional(),
      offset: z.int().min(0).optional(),
    }),
    execute({ channel, project, kind = 'all', q = '', limit = 30, offset = 0 }, { caller }) {
      if (!channel && !project) throw new CmdError('INVALID_ARGUMENTS', '须提供 channel 或 project');
      let targets: { id: string; project: string; name: string }[];
      if (channel) {
        const found = resourceChannel(store, channel);
        if (!found) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
        if (project && found.project !== project) throw new CmdError('INVALID_ARGUMENTS', `频道不属于项目：${channel}`);
        if (mailbox && !mailbox.canRead(caller, found.id)) throw new CmdError('FORBIDDEN', '无权访问该频道');
        targets = [found];
      } else {
        const proj = store.getProject(project!);
        if (!proj || !store.canUserSeeProject(caller, proj.id)) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
        targets = store.listChannels(proj.id).filter(ch => !mailbox || mailbox.canRead(caller, ch.id));
      }

      const artifacts = kind === 'link' || kind === 'canvas' ? [] : targets.flatMap(ch =>
        store.channelArtifacts(ch.project, ch.id)
          .filter(a => a.source !== 'user' || a.message_id !== null)
          .map(a => ({
            id: a.ref, ...attachmentView(a), channel: ch.id, channel_name: ch.name, saved_by: a.saved_by, message_id: a.message_id, created_at: a.saved_at,
          })));
      const canvases = kind === 'all' || kind === 'canvas' ? targets.flatMap(ch =>
        store.listCanvases(ch.project, ch.id).map(c => ({
          id: `canvas:${c.id}`,
          canvas_id: c.id,
          channel: ch.id,
          channel_name: ch.name,
          kind: 'canvas' as const,
          canvas_kind: c.kind,
          version: c.current_version,
          pinned: c.pinned,
          name: c.title,
          snippet: c.summary,
          source: c.created_by.startsWith('user:') ? 'user' as const : 'agent' as const,
          saved_by: c.created_by,
          created_at: c.updated_at,
        }))) : [];
      const links = kind === 'image' || kind === 'file' || kind === 'canvas' ? [] : targets.flatMap(ch => {
        const seen = new Set<string>();
        return store.channelLinkMessages(ch.project, ch.id).flatMap(row =>
          [...row.body.matchAll(/https?:\/\/[^\s<>"'。，；：、！？（）【】《》]+/gi)].flatMap((match, index) => {
            let url = match[0];
            let balance = 0;
            for (const char of url) {
              if (char === '(') balance++;
              else if (char === ')') balance--;
            }
            let end = url.length;
            while (end > 0) {
              const char = url[end - 1];
              if (char === ')' && balance < 0) balance++;
              else if (!'.,;:!?]}\'"`*」』'.includes(char)) break;
              end--;
            }
            url = url.slice(0, end);
            if (!URL.canParse(url) || seen.has(url)) return [];
            seen.add(url);
            const start = Math.max(0, match.index - 48);
            return [{ id: `link:${row.id}:${index}`, kind: 'link' as const, channel: ch.id, channel_name: ch.name, source: row.origin === 'user' || row.from.startsWith('user:') ? 'user' as const : 'agent' as const,
              url, name: url, sender: row.from, message_id: row.id, snippet: row.body.slice(start, match.index + url.length + 48), created_at: row.created_at }];
          }));
      });
      const needle = q.trim().toLowerCase();
      const items = [...artifacts, ...canvases, ...links].filter(item => (kind === 'all' || kind === item.kind || (kind === 'file' && item.kind === 'video')) &&
        (item.kind === 'link'
          ? [item.name, item.url, item.sender, item.snippet, item.channel_name]
          : item.kind === 'canvas'
            ? [item.name, item.snippet, item.canvas_id, item.saved_by, item.channel_name]
            : [item.name, item.ref, item.saved_by, item.channel_name])
          .some(value => value.toLowerCase().includes(needle)));
      items.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
      return { items: items.slice(offset, offset + limit), total: items.length, next_offset: offset + limit < items.length ? offset + limit : null };
    },
  });
}

export function registerArtifactCmds(add: Register, store: Store, root: string, desktops: Pick<Desktops, 'readFile'>, { maxBytes = MAX_ARTIFACT_BYTES, now = () => new Date(), emit = (_channel: string) => {} }: { maxBytes?: number; now?: () => Date; emit?: (channel: string) => void } = {}) {
  // main 只能是本项目，不填即本项目；user 按请求的项目，必须填；canvas 强制锁定画布所属项目。
  function projectOf(caller: string, requested: string | undefined) {
    const cv = parseCanvas(caller);
    if (cv) {
      if (requested !== undefined && requested !== cv.project) throw new CmdError('FORBIDDEN', '画布调用不能访问其他项目');
      if (!store.listChannels(cv.project).length) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${cv.project}`);
      return cv.project;
    }
    const me = callerOf(store, caller);
    const project = requested ?? (me === 'user' ? undefined : me.project);
    if (project === undefined) throw new CmdError('INVALID_ARGUMENTS', '须提供 project');
    const visible = (me === 'user' || me.project === project) && store.listChannels(project).length > 0;
    if (!visible) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
    return project;
  }

  // 归属不符的和不存在的一样处理，不靠引用不可猜。
  function owned(ref: string, project: string) {
    const artifact = store.getArtifact(ref);
    if (!artifact || artifact.project !== project) throw new CmdError('INVALID_ARGUMENTS', `artifact 不存在：${ref}`);
    return artifact;
  }

  add({
    name: 'artifact.save',
    description: `把自己 desktop 里的一个文件保存为产物，返回 artifact 引用；消息里只带引用，不带内容。\n相对路径从 desktop 的主目录算起。只接受普通文件，路径上不能有符号链接，不超过 ${maxBytes / 1024} KiB。`,
    schema: z.strictObject({
      name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/, '名称须为 1 到 100 个字母、数字或 ._-，不以 . 或 - 开头'),
      path: z.string().min(1).max(4096).regex(/^[^\0]+$/, '路径不能含空字符'),
    }),
    roles: ['worker'], risk: 'internal',
    async execute({ name, path }, { caller, signal }) {
      const agent = agentOf(store, caller);
      const result = saveArtifact(store, root, agent, name, await desktops.readFile(agent, path, maxBytes, () => ensureActive(store, caller, signal)), now());
      emit(agent.channel);
      return result;
    },
  });

  add({
    name: 'artifact.get',
    description: '按引用读取一个产物。Agent 限本项目和频道；界面须给 project。\n默认按 UTF-8 文本返回；不是文本时用 encoding: base64。',
    schema: z.strictObject({ ref: text, project: text.optional(), encoding: encoding.optional() }),
    roles: ['user', 'main'], risk: 'read',
    execute({ ref, project, encoding = 'utf8' }, { caller }) {
      const cv = parseCanvas(caller);
      const artifact = owned(ref, projectOf(caller, project));
      if (cv) {
        if (artifact.channel !== cv.channel) {
          throw new CmdError('FORBIDDEN', '画布调用禁止读取其他频道的产物');
        }
      } else {
        const me = callerOf(store, caller);
        if (me === 'user') {
          if (!store.canUserReadChannel(caller, artifact.channel)) throw new CmdError('INVALID_ARGUMENTS', `artifact 不存在：${ref}`);
        } else if (artifact.channel !== me.channel) {
          throw new CmdError('INVALID_ARGUMENTS', `artifact 不存在：${ref}`);
        }
      }
      const limitMiB = MAX_INLINE_ARTIFACT_GET_BYTES / (1024 * 1024);
      const inlineTooLarge = (actualSize: number) => new CmdError(
        'INVALID_ARGUMENTS',
        `产物 ${ref} 体积为 ${formatUploadLimit(actualSize)}，超过 artifact.get 的 ${limitMiB} MiB 内联读取上限，请改用 /assets/${encodeURIComponent(ref)} 下载或通过 shell/fs 工具读取`,
      );
      if (artifact.size > MAX_INLINE_ARTIFACT_GET_BYTES) throw inlineTooLarge(artifact.size);
      const fd = openSync(artifactPath(root, artifact.file), constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new CmdError('INVALID_ARGUMENTS', `artifact 不存在：${ref}`);
        if (st.size > MAX_INLINE_ARTIFACT_GET_BYTES) throw inlineTooLarge(st.size);
        data = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      let content: string;
      if (encoding === 'base64') content = data.toString('base64');
      else {
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(data);
        } catch (e) {
          if (!(e instanceof TypeError)) throw e;
          throw new CmdError('INVALID_ARGUMENTS', `${ref} 不是 UTF-8 文本，请用 encoding: base64`);
        }
      }
      return { ...view(artifact), encoding, content };
    },
  });

  add({
    name: 'artifact.list',
    description: '列出一个项目的产物，最新的在前。main 限本项目；界面须给 project。',
    schema: z.strictObject({ project: text.optional(), limit: z.int().min(1).max(100).optional(), offset: z.int().min(0).optional() }),
    roles: ['user', 'main'], risk: 'read',
    execute({ project, limit = 20, offset = 0 }, { caller }) {
      const cv = parseCanvas(caller);
      const proj = projectOf(caller, project);
      if (cv) {
        const all = store.channelArtifacts(proj, cv.channel)
          .sort((a, b) => b.saved_at.localeCompare(a.saved_at) || a.ref.localeCompare(b.ref));
        const total = all.length;
        return { artifacts: all.slice(offset, offset + limit).map(view), total, next_offset: offset + limit < total ? offset + limit : null };
      }
      if (callerOf(store, caller) === 'user' && !store.isOwner(caller)) {
        if (!store.canUserSeeProject(caller, proj)) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${proj}`);
        const visibleChannels = store.listChannels(proj).filter(ch => store.canUserReadChannel(caller, ch.id));
        const all = visibleChannels.flatMap(ch => store.channelArtifacts(proj, ch.id))
          .sort((a, b) => b.saved_at.localeCompare(a.saved_at) || a.ref.localeCompare(b.ref));
        const total = all.length;
        return { artifacts: all.slice(offset, offset + limit).map(view), total, next_offset: offset + limit < total ? offset + limit : null };
      }
      const { rows, total } = store.listArtifacts(proj, { limit, offset });
      return { artifacts: rows.map(view), total, next_offset: offset + limit < total ? offset + limit : null };
    },
  });

  add({
    name: 'artifact.delete',
    description: '删除本项目的一个产物。不可恢复。',
    schema: z.strictObject({ ref: text }),
    roles: ['main'], risk: 'internal',
    execute({ ref }, { caller }) {
      const artifact = owned(ref, projectOf(caller, undefined));
      // 先删记录：中途失败最多留下没人引用的文件；内容寻址文件仅在无其他引用时删除。
      store.deleteArtifact(ref);
      if (store.countArtifactsByFile(artifact.file) === 0) rmSync(artifactPath(root, artifact.file), { force: true });
      return { deleted: ref };
    },
  });
}
