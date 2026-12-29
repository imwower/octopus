import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { userAccountOf } from './address.ts';
import { isGlobalOnlyGrant, normalizeGrantAppAndTarget, validateGrantableCommand, type GrantCommandPolicy } from './approval.ts';
import { ADMIN, hashPasswordRecord, type Auth } from './auth.ts';
import type { Register } from './index.ts';
import { isRuleExpired, normalizeExpiresAt, userRoles, type PublicUser, type Rule, type Store, type User } from './store.ts';

const text = z.string().trim().min(1);
const ACCOUNT_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const RESERVED_ACCOUNTS = new Set(['daemon', 'system', 'main', 'chat', 'channel', 'all', 'owner', 'member', 'bot', 'octopus']);

// 键为外部来源名（连接器名或应用名），统一小写；同一来源下的外部账号全局只能映射到一个用户。
const externalIdsSchema = z.record(
  z.string().trim().toLowerCase().regex(/^[a-z0-9_-]{1,64}$/, '外部来源名仅含小写字母、数字、_ 和 -，最长 64 字符'),
  z.string().trim().min(1).max(128),
);

function assertExternalIdsFree(store: Store, userId: string, externalIds: Record<string, string>) {
  for (const [provider, externalId] of Object.entries(externalIds)) {
    if (store.listUsersByExternalId(provider, externalId).some(owner => owner.id !== userId)) {
      throw new CmdError('CONFLICT', `外部账号已映射到其他用户：${provider}`);
    }
  }
}

export const userPregrantSchema = z.strictObject({
  scope: z.enum(['project', 'all']).default('project'),
  project: text.optional(),
  app: text.optional(),
  cmd: text,
  target_id: text.optional(),
  expires_at: z.iso.datetime({ offset: true }).optional(),
});

export function toPublicUser(u: User): PublicUser {
  const { password_hash: _hash, ...rest } = u;
  return rest;
}

export function validatePregrantInput(
  store: Store,
  input: z.output<typeof userPregrantSchema>,
  commandPolicy?: GrantCommandPolicy,
) {
  const normalized = normalizeGrantAppAndTarget(store, input.cmd, input.app, input.target_id);
  if (isGlobalOnlyGrant(input.cmd, normalized.app) && input.scope !== 'all') {
    throw new CmdError('INVALID_ARGUMENTS', '宿主机浏览器权限仅支持全局（all）预授权');
  }
  if (input.scope === 'project') {
    if (!input.project) throw new CmdError('INVALID_ARGUMENTS', '项目级预授权须提供 project');
    const proj = store.getProject(input.project);
    if (!proj) throw new CmdError('INVALID_ARGUMENTS', `项目不存在：${input.project}`);
    if (proj.kind === 'internal') throw new CmdError('FORBIDDEN', '不能对内部项目授予普通成员权限');
  } else if (input.project !== undefined) {
    throw new CmdError('INVALID_ARGUMENTS', '全局预授权不能指定 project');
  }
  validateGrantableCommand(input.cmd, normalized.app, commandPolicy, { allowDynamicWildcard: true, targetId: normalized.targetId });
  normalizeExpiresAt(input.expires_at);
  return normalized;
}

export function registerUserCmds(
  register: Register,
  auth: Auth,
  store?: Store,
  options?: { now?: () => Date; onSessionRevoked?: () => void; commandPolicy?: GrantCommandPolicy },
) {
  const now = options?.now ?? (() => new Date());

  register({
    name: 'user.set_password', description: '修改当前登录用户的密码', roles: ['user'], risk: 'internal',
    // 不列出未知字段：schema 错误同样不能把误填的密码带回响应。
    schema: z.object({ current_password: z.string(), new_password: z.string() }),
    async execute({ current_password, new_password }, { caller }) {
      const account = userAccountOf(caller) ?? ADMIN;
      if (!new_password || new_password === ADMIN) throw new CmdError('INVALID_ARGUMENTS', '新密码不能为空或为默认密码');
      let result;
      try {
        result = await auth.setPassword(current_password, new_password, account);
      } catch {
        // 文件系统和密码文件解析错误可能含敏感内容，仅返回固定错误。
        throw new CmdError('EXECUTION_FAILED', '修改密码失败');
      }
      if (result === 'locked') throw new CmdError('TOO_MANY_ATTEMPTS', '尝试次数过多，请稍后重试');
      if (result === 'incorrect') throw new CmdError('CURRENT_PASSWORD_INCORRECT', '当前密码不正确');
      return { account, changed: true };
    },
  });

  if (!store) return;

  const activeGrantsFor = (userId: string, nowIso: string): Rule[] =>
    store.listRulesForUser(userId).filter(r => !isRuleExpired(r.expires_at, nowIso));

  register({
    name: 'user.me',
    description: '获取当前登录用户的身份、建项目权限与生效授权列表。',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    execute(_args, { caller }) {
      const found = store.getUserByCaller(caller);
      if (!found || found.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const nowIso = now().toISOString();
      const grants = found.role === 'owner' ? [] : activeGrantsFor(found.id, nowIso);
      const can_create_project = found.role === 'owner'
        || store.matchRule(null, 'project.create', null, { granteeType: 'member', userId: found.id, nowIso }) !== undefined;
      return {
        ...toPublicUser(found),
        can_create_project,
        grants,
      };
    },
  });

  register({
    name: 'user.list',
    description: '列出全局所有用户、角色、状态与生效授权统计（仅限 owner）。',
    schema: z.strictObject({}),
    roles: ['user'],
    ownerOnly: true,
    risk: 'read',
    execute() {
      const nowIso = now().toISOString();
      const allRules = store.listRules().filter(r => !isRuleExpired(r.expires_at, nowIso));
      const rulesByUser = new Map<string, Rule[]>();
      for (const r of allRules) {
        if (r.grantee_type === 'user' && r.grantee_id) {
          const list = rulesByUser.get(r.grantee_id) ?? [];
          list.push(r);
          rulesByUser.set(r.grantee_id, list);
        }
      }
      return {
        users: store.listUsers().map(u => {
          const grants = rulesByUser.get(u.id) ?? [];
          return {
            ...toPublicUser(u),
            grant_count: grants.length,
            grants,
            channel_count: store.userChannelIds(u.id).size,
          };
        }),
      };
    },
  });

  register({
    name: 'user.directory',
    description: '列出活跃用户基础目录（id、account、display_name、role），供 owner 与项目创建者选择频道成员。',
    schema: z.strictObject({}),
    roles: ['user'],
    risk: 'read',
    execute(_args, { caller }) {
      const me = store.getUserByCaller(caller);
      if (!me || me.status !== 'active') throw new CmdError('FORBIDDEN', '当前用户不可用');
      const isProjectCreator = store.listProjects('user').some(p => p.created_by === me.id);
      if (me.role !== 'owner' && !isProjectCreator) {
        throw new CmdError('FORBIDDEN', '只有管理员或项目创建者可以查看成员目录');
      }
      return {
        users: store.listUsers()
          .filter(u => u.status === 'active')
          .map(({ id, account, display_name, role }) => ({ id, account, display_name, role })),
      };
    },
  });

  register({
    name: 'user.create',
    description: '创建全局用户账号，可选同时写入预授权规则（仅限 owner）。',
    schema: z.strictObject({
      account: z.string().trim().min(1).max(64),
      display_name: z.string().trim().min(1).max(64),
      password: z.string().min(1).optional(),
      role: z.enum(userRoles).default('member'),
      external_ids: externalIdsSchema.optional(),
      pregrants: z.array(userPregrantSchema).max(50).optional(),
    }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    async execute({ account: rawAccount, display_name, password, role, external_ids, pregrants }, { caller }) {
      const account = rawAccount.trim().toLowerCase();
      if (!ACCOUNT_RE.test(account) || RESERVED_ACCOUNTS.has(account)) {
        throw new CmdError('INVALID_ARGUMENTS', '账号名须以小写字母开头，仅含小写字母、数字和 _.-，且不能使用保留名');
      }
      if (password !== undefined && (!password || password === ADMIN)) {
        throw new CmdError('INVALID_ARGUMENTS', '密码不能为空或为默认密码');
      }
      if (store.getUserByAccount(account) || store.getUser(account)) {
        throw new CmdError('CONFLICT', `账号已存在：${account}`);
      }
      const password_hash = password !== undefined ? JSON.stringify(await hashPasswordRecord(password)) : null;
      const at = now().toISOString();
      const createdBy = userAccountOf(caller) ?? ADMIN;
      const { created, grants } = store.transaction(() => {
        if (store.getUserByAccount(account) || store.getUser(account)) {
          throw new CmdError('CONFLICT', `账号已存在：${account}`);
        }
        for (const item of pregrants ?? []) validatePregrantInput(store, item, options?.commandPolicy);
        if (external_ids) assertExternalIdsFree(store, account, external_ids);
        const created = store.addUser({
          id: account,
          account,
          display_name,
          role,
          password_hash,
          status: 'active',
          external_ids: external_ids ?? {},
          created_at: at,
          updated_at: at,
        });
        const grants: Rule[] = [];
        for (const item of pregrants ?? []) {
          const normalized = normalizeGrantAppAndTarget(store, item.cmd, item.app, item.target_id);
          grants.push(store.addRule({
            scope: item.scope,
            project: item.scope === 'project' ? (item.project ?? null) : null,
            cmd: item.cmd,
            target_id: normalized.targetId,
            grantee_type: 'user',
            grantee_id: created.id,
            app: normalized.app ?? null,
            created_by: createdBy,
            expires_at: item.expires_at ?? null,
            source: 'pregrant',
            created_from: null,
            created_at: at,
          }));
        }
        return { created, grants };
      });
      return { user: toPublicUser(created), grants };
    },
  });

  register({
    name: 'user.update',
    description: '更新用户显示名、身份角色或外部账号映射（仅限 owner；不能降级最后一个活跃 owner）。',
    schema: z.strictObject({
      id: text,
      display_name: z.string().trim().min(1).max(64).optional(),
      role: z.enum(userRoles).optional(),
      external_ids: externalIdsSchema.optional(),
    }).refine(
      input => input.display_name !== undefined || input.role !== undefined || input.external_ids !== undefined,
      '须提供至少一项要更新的字段',
    ),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    execute({ id, display_name, role, external_ids }) {
      const { updated, demotedFromOwner } = store.transaction(() => {
        const existing = store.getUser(id);
        if (!existing) throw new CmdError('NOT_FOUND', `用户不存在：${id}`);
        if (existing.role === 'owner' && role === 'member' && existing.status === 'active' && store.activeOwnerCount() <= 1) {
          throw new CmdError('CONFLICT', '不能降级系统最后一个活跃管理员');
        }
        if (external_ids) assertExternalIdsFree(store, id, external_ids);
        const next = store.updateUser(id, {
          ...(display_name === undefined ? {} : { display_name }),
          ...(role === undefined ? {} : { role }),
          ...(external_ids === undefined ? {} : { external_ids }),
          updated_at: now().toISOString(),
        })!;
        return { updated: next, demotedFromOwner: existing.role === 'owner' && next.role === 'member' };
      });
      if (demotedFromOwner) options?.onSessionRevoked?.();
      return { user: toPublicUser(updated) };
    },
  });

  register({
    name: 'user.reset_password',
    description: '重置指定用户密码并作废其现有会话（仅限 owner）。',
    schema: z.object({ id: text, new_password: z.string() }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    async execute({ id, new_password }) {
      if (!new_password || new_password === ADMIN) throw new CmdError('INVALID_ARGUMENTS', '新密码不能为空或为默认密码');
      const existing = store.getUser(id);
      if (!existing) throw new CmdError('NOT_FOUND', `用户不存在：${id}`);
      try {
        await auth.resetPassword(existing.account, new_password);
      } catch {
        throw new CmdError('EXECUTION_FAILED', '重置密码失败');
      }
      options?.onSessionRevoked?.();
      return { id: existing.id, account: existing.account, reset: true };
    },
  });

  register({
    name: 'user.disable',
    description: '禁用指定用户并立即吊销其会话与 WebSocket 连接（仅限 owner；不能禁用自身或最后一个活跃 owner）。',
    schema: z.strictObject({ id: text }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    execute({ id }, { caller }) {
      const callerId = userAccountOf(caller);
      const updated = store.transaction(() => {
        const existing = store.getUser(id);
        if (!existing) throw new CmdError('NOT_FOUND', `用户不存在：${id}`);
        if (existing.id === callerId) throw new CmdError('CONFLICT', '不能禁用当前登录账号');
        if (existing.role === 'owner' && existing.status === 'active' && store.activeOwnerCount() <= 1) {
          throw new CmdError('CONFLICT', '不能禁用系统最后一个活跃管理员');
        }
        return store.updateUser(id, { status: 'disabled', updated_at: now().toISOString() })!;
      });
      auth.revokeUser(updated.account);
      options?.onSessionRevoked?.();
      return { user: toPublicUser(updated) };
    },
  });

  register({
    name: 'user.enable',
    description: '重新启用已禁用的用户（仅限 owner）。',
    schema: z.strictObject({ id: text }),
    roles: ['user'],
    ownerOnly: true,
    risk: 'internal',
    execute({ id }) {
      const existing = store.getUser(id);
      if (!existing) throw new CmdError('NOT_FOUND', `用户不存在：${id}`);
      const updated = store.updateUser(id, { status: 'active', updated_at: now().toISOString() })!;
      return { user: toPublicUser(updated) };
    },
  });
}
