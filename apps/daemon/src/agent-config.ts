// 系统角色默认配置：模型沿用 agent-models.json，职责正文单独保存。
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import type { AgentRole } from './address.ts';
import { cachedStateFile } from './ai-provider.ts';
import type { AgentModels, SingleRole } from './agent-models.ts';
import type { Register } from './index.ts';
import type { Store } from './store.ts';
import { BUILTIN_DUTIES, PUBLIC_RULES } from './runner.ts';
import { ensurePrivateDir, writePrivate } from './state.ts';

const text = z.string().refine(value => value.trim().length > 0, '须包含非空白内容');
const roleSchema = z.enum(['main', 'worker']);
const effortSchema = z.enum(['low', 'medium', 'high', 'max']);
export type Effort = z.infer<typeof effortSchema>;
const systemEffortSchema = z.strictObject({ main: effortSchema.optional(), worker: effortSchema.optional() });
const promptsSchema = z.strictObject({ main: text.optional(), worker: text.optional(), effort: systemEffortSchema.optional() });
const projectSchema = z.string().trim().min(1);
const refList = z.array(text).min(1, '可用模型至少一个').refine(list => new Set(list).size === list.length, '可用模型不能重复');
// worker 没有单个模型，覆盖的是可用模型 models（第 8.2 节）。
const overrideSchema = z.strictObject({ model: text.optional(), models: refList.optional(), prompt: text.optional(), effort: effortSchema.optional() });
// 之前的版本里 worker 的覆盖是单个 model：读的时候按一项的可用模型处理，下次写入时存成 models。
const workerOverride = overrideSchema.transform(({ model, ...rest }): z.output<typeof overrideSchema> => (model === undefined || rest.models !== undefined ? rest : { ...rest, models: [model] }));
const rolesSchema = z.strictObject({ main: overrideSchema.optional(), worker: workerOverride.optional() });
// 频道覆盖按频道 ID 存在 channels 下，继承链为频道 → 项目 → 系统（第 8.2 节）。
const projectConfigSchema = z.strictObject({ projects: z.record(projectSchema, rolesSchema), channels: z.record(projectSchema, rolesSchema).optional() });
const CHANNEL_HINT = '带 channel 时须同时带 project';
const scoped = (value: { project?: string; channel?: string }) => value.channel === undefined || value.project !== undefined;
export const roleGetSchema = z.strictObject({ project: projectSchema.optional(), channel: projectSchema.optional() }).refine(scoped, CHANNEL_HINT);
const roleFields = { role: roleSchema, model: text.nullable().optional(), models: refList.nullable().optional(), prompt: text.nullable().optional(), effort: effortSchema.nullable().optional() };
type Fields = { role: AgentRole; model?: unknown; models?: unknown; prompt?: unknown; effort?: unknown };
const hasField = (value: Fields) => value.model !== undefined || value.models !== undefined || value.prompt !== undefined || value.effort !== undefined;
const fitsRole = (value: Fields) => value.role === 'worker' ? value.model === undefined : value.models === undefined;
const FIELD_HINT = '须提供 model（main）、models（worker）、prompt 或 effort';
const ROLE_HINT = 'worker 用 models 设可用模型，main 用 model';
export const roleUpdateSchema = z.strictObject({ project: projectSchema.optional(), channel: projectSchema.optional(), ...roleFields })
  .refine(hasField, FIELD_HINT).refine(fitsRole, ROLE_HINT).refine(scoped, CHANNEL_HINT);
// project.create 同时带的角色配置：每项是 role.update 的参数去掉 project，同一角色只能出现一次。
export const projectRolesSchema = z.array(z.strictObject(roleFields).refine(hasField, FIELD_HINT).refine(fitsRole, ROLE_HINT))
  .refine(items => new Set(items.map(item => item.role)).size === items.length, '同一角色只能出现一次');
export type RoleGetRequest = z.infer<typeof roleGetSchema>;
export type RoleUpdateRequest = z.infer<typeof roleUpdateSchema>;
export type ProjectRoles = z.infer<typeof projectRolesSchema>;
type RoleOverrides = z.infer<typeof rolesSchema>;
type Source = 'channel' | 'project';
export type ModelField = {
  configured: string | null;
  effective: string | null;
  source: Source | 'system' | null;
  error: 'MODEL_NOT_CONFIGURED' | 'MODEL_REFERENCE_INVALID' | 'MODEL_CAPABILITY_INCOMPATIBLE' | 'MODEL_DISABLED' | 'ACCOUNT_NOT_LOGGED_IN' | 'ACCOUNT_REAUTH_REQUIRED' | null;
};
// worker 的可用模型：configured 是本层设置的列表，effective 是生效的列表，invalid 列出其中用不了的引用和原因。
export type ModelsField = {
  configured: string[] | null;
  effective: string[];
  source: Source | 'system' | null;
  error: 'MODEL_NOT_CONFIGURED' | null;
  invalid: { ref: string; error: Exclude<ModelField['error'], 'MODEL_NOT_CONFIGURED' | null> }[];
};
export type PromptField = { configured: string | null; effective: string; builtin: string; source: Source | 'system' | 'builtin' };
export type EffortField = { configured: Effort | null; effective: Effort | null; source: Source | 'system' | null };
export type RoleConfigView = {
  project: string | null;
  channel: string | null;
  roles: Record<SingleRole, { model: ModelField; prompt: PromptField; effort: EffortField }> & { worker: { models: ModelsField; prompt: PromptField; effort: EffortField } };
  public_rules: string[];
};

function stripLegacyPromptsChat(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete copy.chat;
  if (copy.effort && typeof copy.effort === 'object' && !Array.isArray(copy.effort) && 'chat' in copy.effort) {
    const { chat: _legacyEffort, ...restEffort } = copy.effort as Record<string, unknown>;
    if (Object.keys(restEffort).length) copy.effort = restEffort;
    else delete copy.effort;
  }
  return copy;
}

function stripLegacyScopedChat(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const stripMap = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'chat' in entry) {
        const { chat: _legacy, ...rest } = entry as Record<string, unknown>;
        out[key] = rest;
      } else {
        out[key] = entry;
      }
    }
    return out;
  };
  return {
    ...record,
    ...('projects' in record ? { projects: stripMap(record.projects) } : {}),
    ...('channels' in record ? { channels: stripMap(record.channels) } : {}),
  };
}

export function openAgentConfig(dir: string, models: AgentModels, projects: Pick<Store, 'listChannels'>) {
  const file = join(dir, 'agent-prompts.json');
  const projectFile = join(dir, 'project-agent-config.json');
  const systemCache = cachedStateFile(file, text => promptsSchema.parse(stripLegacyPromptsChat(JSON.parse(text))), () => ({}));
  const projectCache = cachedStateFile(projectFile, text => projectConfigSchema.parse(stripLegacyScopedChat(JSON.parse(text))), () => ({ projects: {} }));
  const read = systemCache.read;
  const readProjects = projectCache.read;
  function requireScope(project: string | undefined, channel?: string) {
    if (project === undefined) return;
    const channels = projects.listChannels(project);
    if (!channels.length) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${project}`);
    if (channel !== undefined && !channels.some(c => c.id === channel)) throw new CmdError('INVALID_ARGUMENTS', `频道不存在：${channel}`);
  }
  // 覆盖的各层，近的在前：频道、项目。系统范围没有覆盖层。
  function layers(project?: string, channel?: string): { source: Source; roles: RoleOverrides | undefined }[] {
    requireScope(project, channel);
    if (project === undefined) return [];
    const config = readProjects();
    return [...(channel === undefined ? [] : [{ source: 'channel' as const, roles: config.channels?.[channel] }]), { source: 'project' as const, roles: config.projects[project] }];
  }
  // 最近一层设了这个字段的值和来源。
  function pick<K extends 'model' | 'models' | 'prompt' | 'effort'>(list: ReturnType<typeof layers>, role: AgentRole, key: K) {
    for (const layer of list) {
      const value = layer.roles?.[role]?.[key];
      if (value !== undefined) return { value, source: layer.source };
    }
    return undefined;
  }
  function view(project?: string, channel?: string): RoleConfigView {
    const list = layers(project, channel);
    const configuredModels = models.read();
    const prompts = read();
    // configured 是本次查询这一层的显式值。
    const own = <K extends 'model' | 'models' | 'prompt' | 'effort'>(role: AgentRole, key: K) => list[0]?.roles?.[role]?.[key] ?? null;
    const systemEffort = prompts.effort ?? {};
    function effortField(role: AgentRole): EffortField {
      const found = pick(list, role, 'effort');
      return { configured: project === undefined ? systemEffort[role] ?? null : own(role, 'effort'),
        effective: found?.value ?? systemEffort[role] ?? null,
        source: found?.source ?? (systemEffort[role] === undefined ? null : 'system') };
    }
    function promptField(role: AgentRole): PromptField {
      const found = pick(list, role, 'prompt');
      const prompt = found?.value ?? prompts[role] ?? null;
      return { configured: project === undefined ? prompts[role] ?? null : own(role, 'prompt'),
        effective: prompt ?? BUILTIN_DUTIES[role].join('\n'), builtin: BUILTIN_DUTIES[role].join('\n'),
        source: found?.source ?? (prompt === null ? 'builtin' : 'system') };
    }
    function role(role: SingleRole) {
      const found = pick(list, role, 'model');
      const model = found?.value ?? configuredModels[role] ?? null;
      return {
        model: { configured: project === undefined ? configuredModels[role] ?? null : own(role, 'model'),
          effective: model, source: found?.source ?? (model === null ? null : 'system'),
          error: model === null ? 'MODEL_NOT_CONFIGURED' : models.error(model) } satisfies ModelField,
        prompt: promptField(role), effort: effortField(role),
      };
    }
    function worker() {
      const found = pick(list, 'worker', 'models');
      const refs = [...(found?.value ?? configuredModels.worker ?? [])];
      const configured = project === undefined ? configuredModels.worker ?? null : own('worker', 'models');
      const invalid = refs.flatMap(ref => {
        const error = models.error(ref);
        return error === null ? [] : [{ ref, error }];
      });
      return {
        models: { configured: configured?.slice() ?? null, effective: refs,
          source: found?.source ?? (refs.length ? 'system' : null), error: refs.length ? null : 'MODEL_NOT_CONFIGURED', invalid } satisfies ModelsField,
        prompt: promptField('worker'), effort: effortField('worker'),
      };
    }
    return { project: project ?? null, channel: channel ?? null, roles: { main: role('main'), worker: worker() }, public_rules: [...PUBLIC_RULES] };
  }
  function checkModel(model: string | null | undefined) {
    if (model === undefined || model === null) return;
    const error = models.error(model);
    if (error === 'MODEL_DISABLED') throw new CmdError('INVALID_ARGUMENTS', '此模型已禁用，请重新选择或启用模型');
    if (error === 'MODEL_REFERENCE_INVALID' || error === 'MODEL_CAPABILITY_INCOMPATIBLE') throw new CmdError('INVALID_ARGUMENTS', error === 'MODEL_CAPABILITY_INCOMPATIBLE' ? '此模型不支持角色运行，请重新选择模型' : '模型引用不存在，请重新选择模型');
  }
  function checkModels(list: string[] | null | undefined) {
    for (const ref of list ?? []) checkModel(ref);
  }
  // 项目覆盖的单角色部分更新：省略的不改，null 恢复继承。
  function applyFields(roles: RoleOverrides, { role, model, models: list, prompt, effort }: ProjectRoles[number]) {
    const fields = roles[role] ?? {};
    if (model === null) delete fields.model;
    else if (model !== undefined) fields.model = model;
    if (list === null) delete fields.models;
    else if (list !== undefined) fields.models = list;
    if (prompt === null) delete fields.prompt;
    else if (prompt !== undefined) fields.prompt = prompt;
    if (effort === null) delete fields.effort;
    else if (effort !== undefined) fields.effort = effort;
    if (Object.keys(fields).length) roles[role] = fields;
    else delete roles[role];
  }
  return {
    view,
    effort(role: AgentRole, project?: string, channel?: string) {
      return pick(layers(project, channel), role, 'effort')?.value ?? read().effort?.[role];
    },
    model(role: SingleRole, project?: string, channel?: string) {
      return pick(layers(project, channel), role, 'model')?.value ?? models.get(role);
    },
    // worker 的可用模型：频道或项目整组覆盖，否则用系统设置；都没有时为空列表。
    workerModels(project?: string, channel?: string): string[] {
      return pick(layers(project, channel), 'worker', 'models')?.value.slice() ?? models.workers() ?? [];
    },
    prompt(role: AgentRole, project?: string, channel?: string) {
      return pick(layers(project, channel), role, 'prompt')?.value ?? read()[role] ?? BUILTIN_DUTIES[role].join('\n');
    },
    update(input: RoleUpdateRequest) {
      const { project, channel, role, model, models: list, prompt, effort } = roleUpdateSchema.parse(input);
      requireScope(project, channel);
      checkModel(model);
      checkModels(list);
      // 先读取、验证配置；损坏文件不能被部分更新掩盖。
      models.read();
      const prompts = structuredClone(read());
      if (project !== undefined) {
        const config = structuredClone(readProjects());
        const channels = config.channels ?? {};
        const roles = (channel === undefined ? config.projects[project] : channels[channel]) ?? {};
        applyFields(roles, { role, model, models: list, prompt, effort });
        if (channel === undefined) {
          if (Object.keys(roles).length) config.projects[project] = roles;
          else delete config.projects[project];
        } else {
          if (Object.keys(roles).length) channels[channel] = roles;
          else delete channels[channel];
          if (Object.keys(channels).length) config.channels = channels;
          else delete config.channels;
        }
        ensurePrivateDir(dir);
        writePrivate(projectFile, `${JSON.stringify(config, null, 2)}\n`);
        projectCache.invalidate();
        return view(project, channel);
      }
      const modelFile = join(dir, 'agent-models.json');
      const changesModels = model !== undefined || list !== undefined;
      const changesSettings = prompt !== undefined || effort !== undefined;
      const previousModels = changesModels && changesSettings && existsSync(modelFile) ? readFileSync(modelFile, 'utf8') : undefined;
      if (list !== undefined) models.setWorkers(list);
      else if (model !== undefined && role !== 'worker') models.set(role, model);
      if (changesSettings) {
        if (prompt === null) delete prompts[role];
        else if (prompt !== undefined) prompts[role] = prompt;
        if (effort !== undefined) {
          const configured = prompts.effort ?? {};
          if (effort === null) delete configured[role];
          else configured[role] = effort;
          if (Object.keys(configured).length) prompts.effort = configured;
          else delete prompts.effort;
        }
        try {
          ensurePrivateDir(dir);
          writePrivate(file, `${JSON.stringify(prompts, null, 2)}\n`);
          systemCache.invalidate();
        } catch (error) {
          // 两份 JSON 各自原子写；第二份失败时恢复本次已经写入的模型。
          if (changesModels) {
            try {
              if (previousModels === undefined) unlinkSync(modelFile);
              else writePrivate(modelFile, previousModels);
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], '职责保存失败，模型恢复也失败，请重新读取角色配置核对');
            }
          }
          throw error;
        }
      }
      return view();
    },
    // 新建项目的角色覆盖（project.create）：先校验全部字段再一次写入，项目已有的覆盖不保留。
    // 在建项目的事务里调用；返回恢复原文件的函数，事务没提交时调用。没有要写的字段时不动文件。
    createProjectRoles(project: string, items: ProjectRoles) {
      for (const { model, models: list } of items) { checkModel(model); checkModels(list); }
      const roles: RoleOverrides = {};
      for (const item of items) applyFields(roles, item);
      if (!Object.keys(roles).length) return () => {};
      const previous = existsSync(projectFile) ? readFileSync(projectFile, 'utf8') : undefined;
      const config = structuredClone(readProjects());
      config.projects[project] = roles;
      ensurePrivateDir(dir);
      writePrivate(projectFile, `${JSON.stringify(config, null, 2)}\n`);
      projectCache.invalidate();
      return () => {
        if (previous === undefined) unlinkSync(projectFile);
        else writePrivate(projectFile, previous);
        projectCache.invalidate();
      };
    },
    // 检查哪些系统默认、项目或频道角色配置引用了该提供商，用于删除前拦截。
    providerReferences(providerId: string): string[] {
      const prefix = `${providerId}/`;
      const uses = (ref: string | undefined) => ref?.startsWith(prefix) === true;
      const usesAny = (list: string[] | undefined) => list?.some(ref => ref.startsWith(prefix)) === true;
      const refs: string[] = [];
      const sys = models.read();
      if (uses(sys.main)) refs.push('系统默认 · main');
      if (usesAny(sys.worker)) refs.push('系统默认 · worker');
      const scoped = readProjects();
      for (const [project, roles] of Object.entries(scoped.projects)) {
        if (uses(roles.main?.model) || usesAny(roles.worker?.models)) {
          refs.push(`项目 ${project}`);
        }
      }
      for (const [channel, roles] of Object.entries(scoped.channels ?? {})) {
        if (uses(roles.main?.model) || usesAny(roles.worker?.models)) {
          refs.push(`频道 ${channel}`);
        }
      }
      return refs;
    },
    deleteProject(project: string, channelIds: readonly string[] = []) {
      if (!existsSync(projectFile)) return;
      const config = structuredClone(readProjects());
      let dirty = false;
      if (project in config.projects) {
        delete config.projects[project];
        dirty = true;
      }
      if (config.channels) {
        for (const ch of channelIds) {
          if (ch in config.channels) {
            delete config.channels[ch];
            dirty = true;
          }
        }
        if (Object.keys(config.channels).length === 0) delete config.channels;
      }
      if (!dirty) return;
      ensurePrivateDir(dir);
      writePrivate(projectFile, `${JSON.stringify(config, null, 2)}\n`);
      projectCache.invalidate();
    },
    deleteChannel(channel: string) {
      if (!existsSync(projectFile)) return;
      const config = structuredClone(readProjects());
      if (!config.channels || !(channel in config.channels)) return;
      delete config.channels[channel];
      if (Object.keys(config.channels).length === 0) delete config.channels;
      ensurePrivateDir(dir);
      writePrivate(projectFile, `${JSON.stringify(config, null, 2)}\n`);
      projectCache.invalidate();
    },
  };
}
export type AgentConfig = ReturnType<typeof openAgentConfig>;

export function registerRoleCmds(add: Register, config: AgentConfig, opts?: { onChanged?: () => void }) {
  add({ name: 'role.get', description: '读取系统默认、项目或频道（带 project 和 channel）的角色模型、职责和公共规则', schema: roleGetSchema, roles: ['user'], ownerOnly: true, risk: 'read', execute: args => config.view(args.project, args.channel) });
  add({
    name: 'role.update',
    description: '更新单个系统、项目或频道（带 project 和 channel）角色的模型、职责或思考强度；main 用 model，worker 用 models（可用模型，整组替换，至少一个）；null 清除本层设置，职责在新会话生效',
    schema: roleUpdateSchema,
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    execute: args => {
      const updated = config.update(args);
      opts?.onChanged?.();
      return updated;
    },
  });
}
