// 全局技能库、项目启用与宿主机白名单安全扫描导入（docs/design.md 第 8.6 节）。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { callerOf, userAccountOf } from './address.ts';
import type { Register } from './index.ts';
import { stateDir } from './state.ts';
import type { Store } from './store.ts';

export const HOST_SKILL_ROOTS = ['claude', 'codex', 'agents', 'agy'] as const;
export type HostSkillRoot = typeof HOST_SKILL_ROOTS[number];

export const MAX_SKILL_BYTES = 64 * 1024;
export const SKILL_READ_MAX_JSON_CHARS = 44_000;
export const SKILL_READ_MAX_CHARS = SKILL_READ_MAX_JSON_CHARS;
const SKILL_READ_TRUNCATED_SUFFIX = '\n\n[正文已截断]';
const SLUG_MAX = 64;
const NAME_MAX = 120;
const DESC_MAX = 500;
const NOTE_MAX = 300;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const text = z.string().trim().min(1);

export interface HostSkillScannerOptions {
  homeDir?: string;
  stateDir?: string;
  hostRoots?: Partial<Record<HostSkillRoot, string>>;
  forbiddenDirs?: readonly string[];
}

export interface ScannedHostSkill {
  root: HostSkillRoot;
  slug: string;
  source_ref: string;
  name: string;
  description: string;
  size: number;
}

interface ScannedHostSkillInternal extends ScannedHostSkill {
  body: string;
}

export interface SkillCmdsOptions extends HostSkillScannerOptions {
  emitSkillsUpdated?: () => void;
  emitProjectSkillsUpdated?: (project: string) => void;
}

export function normalizeSkillSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX);
}

function validateSlug(slug: string): string {
  if (!slug) throw new CmdError('INVALID_ARGUMENTS', '技能标识不能为空，须包含小写字母或数字');
  if (slug.length > SLUG_MAX || !SLUG_RE.test(slug)) {
    throw new CmdError('INVALID_ARGUMENTS', '技能标识只能用小写字母、数字和 -，以字母或数字开头，最长 64 个字符');
  }
  return slug;
}

function validateBody(body: string): string {
  if (!body.trim()) throw new CmdError('INVALID_ARGUMENTS', '技能正文不能为空');
  if (body.includes('\0')) throw new CmdError('INVALID_ARGUMENTS', '技能正文不能包含二进制 NUL 字节');
  if (Buffer.byteLength(body, 'utf8') > MAX_SKILL_BYTES) {
    throw new CmdError('INVALID_ARGUMENTS', `技能正文不能超过 ${MAX_SKILL_BYTES / 1024} KiB`);
  }
  return body;
}

function actorOf(store: Store, caller: string): string {
  return store.getUserByCaller(caller)?.account ?? userAccountOf(caller) ?? caller;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\nrt])/g, (_, ch: string) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      return ch;
    });
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function firstNonHeadingLine(body: string, maxLen: number): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('```') || line === '---') continue;
    const clean = line.replace(/\s+/g, ' ');
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }
  return '';
}

export function parseSkillMarkdown(raw: string): { name?: string; description?: string; body: string } {
  const content = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return { body: content.trim() };
  }
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIndex = i;
      break;
    }
  }
  if (endIndex < 0) {
    return { body: content.trim() };
  }
  const fmLines = lines.slice(1, endIndex);
  const fields: Record<string, string> = {};
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rest = match[2].trim();
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const folded = rest.startsWith('>');
      const block: string[] = [];
      while (i + 1 < fmLines.length) {
        const next = fmLines[i + 1];
        if (!next.trim()) {
          block.push('');
          i++;
          continue;
        }
        if (/^[ \t]+/.test(next)) {
          block.push(next.trim());
          i++;
          continue;
        }
        break;
      }
      fields[key] = (folded ? block.join(' ') : block.join('\n')).trim();
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }
  const bodyAfter = lines.slice(endIndex + 1).join('\n').trim();
  return {
    name: fields.name?.trim() || undefined,
    description: fields.description?.trim() || undefined,
    body: bodyAfter || content.trim(),
  };
}

function defaultHostRootPaths(home: string): Record<HostSkillRoot, string> {
  return {
    claude: join(home, '.claude', 'skills'),
    codex: join(home, '.codex', 'skills'),
    agents: join(home, '.agents', 'skills'),
    agy: join(home, '.gemini', 'antigravity', 'skills'),
  };
}

function defaultForbiddenDirs(home: string, currentStateDir: string): string[] {
  return [
    currentStateDir,
    join(home, '.octopus'),
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.config', 'skill-secrets'),
    join(home, '.baa'),
    '/etc',
    '/private/etc',
    '/var/root',
    '/private/var/root',
    '/var/db',
    '/private/var/db',
    '/var/log',
    '/private/var/log',
  ];
}

function normalizeForbiddenDirs(dirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const dir of dirs) {
    if (!dir) continue;
    const resolved = resolve(dir);
    out.add(resolved);
    try {
      if (existsSync(resolved)) out.add(realpathSync(resolved));
    } catch {
      // Unreadable or broken path still stays blocked by its resolved prefix.
    }
  }
  return [...out];
}

function isInsideDir(targetReal: string, dirReal: string): boolean {
  if (dirReal === sep) return true;
  return targetReal === dirReal || targetReal.startsWith(dirReal + sep);
}

function isStrictlyInsideDir(targetReal: string, dirReal: string): boolean {
  if (dirReal === sep) return targetReal.length > 1 && targetReal.startsWith(sep);
  return targetReal.startsWith(dirReal + sep);
}

function isForbiddenPath(targetReal: string, forbidden: readonly string[]): boolean {
  return forbidden.some(dir => isInsideDir(targetReal, dir));
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];

function hasSecretContent(raw: string): boolean {
  for (const re of SECRET_PATTERNS) {
    if (re.test(raw)) return true;
  }
  const bearerRe = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})\b/gi;
  for (const match of raw.matchAll(bearerRe)) {
    const token = match[1];
    if (/^[a-z]+(?:-[a-z]+)+$/.test(token)) continue;
    return true;
  }
  return false;
}

function scanHostSkillsInternal(
  roots: readonly HostSkillRoot[],
  options: HostSkillScannerOptions = {},
): ScannedHostSkillInternal[] {
  const home = options.homeDir ?? homedir();
  const currentState = options.stateDir ?? stateDir();
  const rootMap = { ...defaultHostRootPaths(home), ...(options.hostRoots ?? {}) };
  const forbidden = normalizeForbiddenDirs(options.forbiddenDirs ?? defaultForbiddenDirs(home, currentState));

  // 允许跨 4 个白名单技能根目录的合法软链，但严格拦截任何逃逸到 4 个根目录之外的实路径。
  const approvedRealRoots: string[] = [];
  for (const approvedRoot of HOST_SKILL_ROOTS) {
    const dir = rootMap[approvedRoot];
    if (!dir || !existsSync(dir)) continue;
    try {
      const resolved = realpathSync(dir);
      if (statSync(resolved).isDirectory() && !isForbiddenPath(resolved, forbidden)) {
        approvedRealRoots.push(resolved);
      }
    } catch {
      // ignore missing or unreadable roots
    }
  }
  const isWithinApprovedRoots = (targetReal: string) =>
    approvedRealRoots.some(dir => isStrictlyInsideDir(targetReal, dir));

  const seenRealFiles = new Set<string>();
  const items: ScannedHostSkillInternal[] = [];

  for (const root of roots) {
    const rootDir = rootMap[root];
    if (!rootDir || !existsSync(rootDir)) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(rootDir);
      if (!statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    if (isForbiddenPath(realRoot, forbidden)) continue;

    let entries: string[];
    try {
      entries = readdirSync(realRoot).sort((a, b) => a.localeCompare(b));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry || entry.startsWith('.')) continue;
      const slug = normalizeSkillSlug(entry);
      if (!slug || !SLUG_RE.test(slug)) continue;

      let realEntry: string;
      try {
        realEntry = realpathSync(join(realRoot, entry));
        if (!statSync(realEntry).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isForbiddenPath(realEntry, forbidden) || !isWithinApprovedRoots(realEntry)) continue;

      const skillFile = join(realEntry, 'SKILL.md');
      if (!existsSync(skillFile)) continue;

      let realFile: string;
      let st;
      try {
        realFile = realpathSync(skillFile);
        if (basename(realFile) !== 'SKILL.md') continue;
        if (isForbiddenPath(realFile, forbidden) || !isWithinApprovedRoots(realFile)) continue;
        st = statSync(realFile);
        if (!st.isFile() || st.size <= 0 || st.size > MAX_SKILL_BYTES) continue;
      } catch {
        continue;
      }
      if (seenRealFiles.has(realFile)) continue;

      let rawBuf: Buffer;
      try {
        rawBuf = readFileSync(realFile);
      } catch {
        continue;
      }
      if (rawBuf.byteLength > MAX_SKILL_BYTES || rawBuf.includes(0)) continue;

      const rawText = rawBuf.toString('utf8');
      if (hasSecretContent(rawText)) continue;

      const parsed = parseSkillMarkdown(rawText);
      if (!parsed.body.trim()) continue;
      seenRealFiles.add(realFile);

      const name = (parsed.name ?? entry).trim().slice(0, NAME_MAX) || slug;
      const description = (parsed.description ?? firstNonHeadingLine(parsed.body, 200)).trim().slice(0, DESC_MAX);
      items.push({
        root,
        slug,
        source_ref: `${root}:${slug}`,
        name,
        description,
        size: rawBuf.byteLength,
        body: parsed.body,
      });
    }
  }
  return items;
}

export function scanHostSkills(
  roots: readonly HostSkillRoot[] = HOST_SKILL_ROOTS,
  options: HostSkillScannerOptions = {},
): ScannedHostSkill[] {
  return scanHostSkillsInternal(roots, options).map(({ body: _body, ...item }) => item);
}

export function registerSkillCmds(register: Register, store: Store, options: SkillCmdsOptions = {}) {
  const emitSkillsUpdated = () => options.emitSkillsUpdated?.();
  const emitProjectSkillsUpdated = (project: string) => options.emitProjectSkillsUpdated?.(project);

  register({
    name: 'skill.list',
    description: '列出全局技能库中的所有技能及其生效版本、来源与启用项目。',
    schema: z.strictObject({}),
    roles: ['user'],
    ownerOnly: true,
    risk: 'read',
    execute() {
      return { skills: store.listSkills() };
    },
  });

  register({
    name: 'skill.get',
    description: '获取单个技能的详情、生效正文与修订历史。',
    schema: z.strictObject({ id: text }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'read',
    execute({ id }) {
      const skill = store.getSkill(id);
      if (!skill) throw new CmdError('NOT_FOUND', `技能不存在：${id}`);
      return { skill };
    },
  });

  register({
    name: 'skill.create',
    description: '新建全局技能并创建初始 v1 修订。',
    schema: z.strictObject({
      name: text.max(NAME_MAX),
      slug: z.string().trim().max(SLUG_MAX).optional(),
      description: z.string().trim().max(DESC_MAX).optional(),
      body: z.string(),
      note: z.string().trim().max(NOTE_MAX).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'recoverable',
    execute({ name, slug, description, body, note }, { caller }) {
      const normalizedSlug = validateSlug(normalizeSkillSlug(slug && slug.length > 0 ? slug : name));
      const cleanBody = validateBody(body);
      if (store.getSkillBySlug(normalizedSlug)) {
        throw new CmdError('CONFLICT', `已存在同标识技能：${normalizedSlug}`);
      }
      const skill = store.createSkill({
        slug: normalizedSlug,
        name: name.trim(),
        description: description ?? '',
        body: cleanBody,
        note: note ?? '',
        source_kind: 'manual',
        source_ref: null,
        actor: actorOf(store, caller),
      });
      emitSkillsUpdated();
      return { skill };
    },
  });

  register({
    name: 'skill.update',
    description: '更新技能内容并生成新的生效修订，自动裁剪超出保留上限的非生效历史。',
    schema: z.strictObject({
      id: text,
      name: text.max(NAME_MAX).optional(),
      description: z.string().trim().max(DESC_MAX).optional(),
      body: z.string().optional(),
      note: z.string().trim().max(NOTE_MAX).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'recoverable',
    execute({ id, name, description, body, note }, { caller }) {
      if (name === undefined && description === undefined && body === undefined) {
        throw new CmdError('INVALID_ARGUMENTS', '至少需要提供 name、description 或 body 之一');
      }
      const cleanBody = body === undefined ? undefined : validateBody(body);
      const skill = store.updateSkill(id, {
        name: name?.trim(),
        description,
        body: cleanBody,
        note: note ?? '',
        actor: actorOf(store, caller),
      });
      if (!skill) throw new CmdError('NOT_FOUND', `技能不存在：${id}`);
      emitSkillsUpdated();
      for (const proj of skill.enabled_projects) emitProjectSkillsUpdated(proj);
      return { skill };
    },
  });

  register({
    name: 'skill.activate',
    description: '将技能的指定历史修订切换为全局生效版本。',
    schema: z.strictObject({
      id: text,
      revision: z.number().int().positive(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'recoverable',
    execute({ id, revision }, { caller }) {
      const res = store.activateSkillRevision(id, revision, actorOf(store, caller));
      if (res.status === 'not_found') throw new CmdError('NOT_FOUND', `技能不存在：${id}`);
      if (res.status === 'revision_not_found') throw new CmdError('NOT_FOUND', `修订不存在：v${revision}`);
      emitSkillsUpdated();
      for (const proj of res.skill.enabled_projects) emitProjectSkillsUpdated(proj);
      return { skill: res.skill };
    },
  });

  register({
    name: 'skill.delete',
    description: '删除全局技能及其全部修订和项目启用关系。',
    schema: z.strictObject({ id: text }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'external',
    execute({ id }) {
      const res = store.deleteSkill(id);
      if (!res.deleted) throw new CmdError('NOT_FOUND', `技能不存在：${id}`);
      emitSkillsUpdated();
      for (const proj of res.affected_projects) emitProjectSkillsUpdated(proj);
      return { deleted: true, affected_projects: res.affected_projects };
    },
  });

  register({
    name: 'skill.scan_host',
    description: '只读扫描宿主机白名单技能目录（claude/codex/agents/agy），返回脱敏后的可导入技能列表。',
    schema: z.strictObject({
      roots: z.array(z.enum(HOST_SKILL_ROOTS)).min(1).max(HOST_SKILL_ROOTS.length).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'read',
    execute({ roots }) {
      const selected = roots ? [...new Set(roots)] : [...HOST_SKILL_ROOTS];
      const scanned = scanHostSkills(selected, options);
      const items = scanned.map(item => {
        const existing = store.getSkillBySlug(item.slug);
        return {
          ...item,
          exists: Boolean(existing),
          existing_id: existing?.id ?? null,
          existing_revision: existing?.active_revision ?? null,
        };
      });
      return { roots: selected, items };
    },
  });

  register({
    name: 'skill.import_host',
    description: '从宿主机白名单技能目录按勾选项安全导入或覆盖更新到全局技能库。',
    schema: z.strictObject({
      items: z.array(z.strictObject({
        root: z.enum(HOST_SKILL_ROOTS),
        slug: text.max(SLUG_MAX),
      })).min(1).max(100),
      on_conflict: z.enum(['skip', 'overwrite']).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'recoverable',
    execute({ items, on_conflict = 'skip' }, { caller }) {
      const roots = [...new Set(items.map(i => i.root))];
      const scanned = scanHostSkillsInternal(roots, options);
      const byKey = new Map(scanned.map(item => [`${item.root}:${item.slug}`, item]));
      const actor = actorOf(store, caller);
      const imported: { id: string; slug: string; name: string; revision: number }[] = [];
      const updated: { id: string; slug: string; name: string; revision: number }[] = [];
      const skipped: { slug: string; reason: 'conflict' | 'not_found' }[] = [];
      const affectedProjects = new Set<string>();
      const seenKeys = new Set<string>();

      for (const req of items) {
        const slug = normalizeSkillSlug(req.slug);
        const key = `${req.root}:${slug}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const entry = byKey.get(key);
        if (!entry) {
          skipped.push({ slug: slug || req.slug, reason: 'not_found' });
          continue;
        }
        const existing = store.getSkillBySlug(entry.slug);
        if (existing) {
          if (on_conflict === 'skip') {
            skipped.push({ slug: entry.slug, reason: 'conflict' });
            continue;
          }
          const next = store.updateSkill(existing.id, {
            name: entry.name,
            description: entry.description,
            body: entry.body,
            note: '从本机重新导入',
            source_kind: 'host_import',
            source_ref: entry.source_ref,
            actor,
          });
          if (next) {
            updated.push({ id: next.id, slug: next.slug, name: next.name, revision: next.active_revision });
            for (const proj of next.enabled_projects) affectedProjects.add(proj);
          }
        } else {
          const created = store.createSkill({
            slug: entry.slug,
            name: entry.name,
            description: entry.description,
            body: entry.body,
            note: '从本机导入',
            source_kind: 'host_import',
            source_ref: entry.source_ref,
            actor,
          });
          imported.push({ id: created.id, slug: created.slug, name: created.name, revision: created.active_revision });
        }
      }
      if (imported.length || updated.length) emitSkillsUpdated();
      for (const proj of affectedProjects) emitProjectSkillsUpdated(proj);
      return { imported, updated, skipped };
    },
  });

  register({
    name: 'project.skills_list',
    description: '列出项目的技能启用状态。所有者可见全局技能库与启用开关，普通成员仅可见本项目已启用技能。',
    schema: z.strictObject({ project: text }),
    roles: ['user'],
    risk: 'read',
    execute({ project }, { caller }) {
      const visible = store.canUserSeeProject(caller, project);
      const proj = visible ? store.getProject(project) : undefined;
      if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
      const owner = store.isOwner(caller);
      return {
        project: proj.id,
        editable: owner,
        skills: store.listProjectSkills(proj.id, { enabledOnly: !owner }),
      };
    },
  });

  register({
    name: 'project.skills_set',
    description: '启用或停用指定项目中的某个全局技能。',
    schema: z.strictObject({
      project: text,
      skill_id: text,
      enabled: z.boolean(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'recoverable',
    execute({ project, skill_id, enabled }, { caller }) {
      const res = store.setProjectSkill(project, skill_id, enabled, actorOf(store, caller));
      if (res.status === 'project_not_found') throw new CmdError('NOT_FOUND', `项目不存在：${project}`);
      if (res.status === 'skill_not_found') throw new CmdError('NOT_FOUND', `技能不存在：${skill_id}`);
      if (res.changed) {
        emitProjectSkillsUpdated(project);
        emitSkillsUpdated();
      }
      return { project, skill_id: res.skill_id, enabled: res.enabled, changed: res.changed };
    },
  });

  register({
    name: 'skill.read',
    description: '按技能 ID 或标识读取当前项目已启用技能的生效版本正文。',
    schema: z.strictObject({ id: text }),
    roles: ['main', 'worker'],
    grantable: false,
    noReplay: true,
    risk: 'read',
    execute({ id }, { caller }) {
      const me = callerOf(store, caller);
      if (me === 'user') throw new CmdError('FORBIDDEN', '仅 Agent 可调用 skill.read');
      const res = store.getActiveProjectSkill(me.project, id);
      if (res.status === 'not_found') throw new CmdError('NOT_FOUND', `技能不存在：${id}`);
      if (res.status === 'not_enabled') throw new CmdError('FORBIDDEN', `技能未在当前项目启用：${id}`);
      const base = {
        id: res.skill.id,
        slug: res.skill.slug,
        name: res.skill.name,
        description: res.skill.description,
        revision: res.skill.revision,
      };
      const fullResult = { ...base, body: res.skill.body, truncated: false };
      if (JSON.stringify(fullResult).length <= SKILL_READ_MAX_JSON_CHARS) {
        return fullResult;
      }
      const full = res.skill.body;
      const make = (len: number) => ({
        ...base,
        body: `${full.slice(0, len)}${SKILL_READ_TRUNCATED_SUFFIX}`,
        truncated: true,
      });
      let lo = 0;
      let hi = full.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (JSON.stringify(make(mid)).length <= SKILL_READ_MAX_JSON_CHARS) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      if (lo > 0) {
        const lastCode = full.charCodeAt(lo - 1);
        if (lastCode >= 0xd800 && lastCode <= 0xdbff) lo -= 1;
      }
      return make(lo);
    },
  });
}
