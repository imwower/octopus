import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { CmdError } from '@octopus/catalog';
import { z } from 'zod';
import type { Register } from './index.ts';
import type { Store } from './store.ts';

export const TOKEN_ISSUE = 'account.token_issue';
export const NODE_ACCESS_GET = 'account.node_access_get';
export const approvalPolicy = z.enum(['local', 'delegate', 'auto']);
export type ApprovalPolicy = z.infer<typeof approvalPolicy>;
const scopeKeys = ['projects', 'connectors', 'apps'] as const;
const identifier = z.string().trim().min(1);
const scopeSchema = z.strictObject({
  projects: z.array(identifier),
  connectors: z.array(identifier),
  apps: z.array(identifier),
});
type Scope = z.infer<typeof scopeSchema>;
const tokenRowSchema = z.object({
  approval_policy: approvalPolicy.default('local'),
  id: z.string(),
  label: z.string(),
  created_at: z.string(),
  revoked_at: z.string().nullable(),
});
export const nodeTokenViewSchema = tokenRowSchema.extend({ scope: scopeSchema, projects: z.array(identifier).optional() });
export type NodeAccessToken = z.infer<typeof nodeTokenViewSchema>;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');

export function openNodeTokens(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_access (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS node_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      approval_policy TEXT NOT NULL DEFAULT 'local'
    );
    CREATE TABLE IF NOT EXISTS node_token_scope (
      token_id TEXT NOT NULL REFERENCES node_tokens(id),
      kind TEXT NOT NULL,
      object TEXT NOT NULL,
      PRIMARY KEY (token_id, kind, object)
    );
    CREATE TRIGGER IF NOT EXISTS node_token_project_deleted AFTER DELETE ON projects
    BEGIN
      DELETE FROM node_token_scope WHERE kind = 'projects' AND object = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS node_token_service_deleted AFTER DELETE ON apps
    BEGIN
      DELETE FROM node_token_scope WHERE kind = 'apps' AND object = OLD.name;
    END;
  `);
  if (!db.prepare('PRAGMA table_info(node_tokens)').all().some(column => column.name === 'approval_policy')) {
    db.exec("ALTER TABLE node_tokens ADD COLUMN approval_policy TEXT NOT NULL DEFAULT 'local'");
  }
  const revoked = new Set<(id: string) => void>();
  const accessChanged = new Set<() => void>();
  const scopeChanged = new Set<(id: string, projects: string[]) => void>();
  const inbound = db.prepare('SELECT enabled FROM node_access WHERE id = 1');
  const setInbound = db.prepare('INSERT INTO node_access VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled');
  const get = db.prepare('SELECT id, label, created_at, revoked_at, approval_policy FROM node_tokens WHERE id = ?');
  const list = db.prepare('SELECT id, label, created_at, revoked_at, approval_policy FROM node_tokens ORDER BY created_at, id');
  const issue = db.prepare('INSERT INTO node_tokens (id, label, key_hash, created_at, approval_policy) VALUES (?, ?, ?, ?, ?)');
  const revoke = db.prepare('UPDATE node_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?');
  const find = db.prepare('SELECT id, label, created_at, revoked_at, approval_policy FROM node_tokens WHERE key_hash = ? AND revoked_at IS NULL');
  const readScope = db.prepare('SELECT kind, object FROM node_token_scope WHERE token_id = ? ORDER BY object');
  const clearScope = db.prepare('DELETE FROM node_token_scope WHERE token_id = ?');
  const addScope = db.prepare('INSERT INTO node_token_scope (token_id, kind, object) VALUES (?, ?, ?)');

  function view(row: unknown): NodeAccessToken {
    const token = tokenRowSchema.parse(row);
    const scope: Scope = { projects: [], connectors: [], apps: [] };
    for (const entry of readScope.all(token.id)) {
      const { kind, object } = z.object({ kind: z.enum(scopeKeys), object: z.string() }).parse(entry);
      scope[kind].push(object);
    }
    return { ...token, scope, projects: scope.projects };
  }

  // 写入记录与范围由命令调用方放在同一事务里。
  function setScope(id: string, scope: Scope) {
    const previous = scopeChanged.size ? view(get.get(id)).scope.projects : [];
    clearScope.run(id);
    for (const kind of scopeKeys) {
      for (const object of new Set(scope[kind])) addScope.run(id, kind, object);
    }
    if (!scope.projects.includes('*') && previous.some(project => !scope.projects.includes(project))) {
      for (const listener of scopeChanged) listener(id, scope.projects);
    }
  }

  return {
    inboundEnabled: () => inbound.get()?.enabled === 1,
    setInboundEnabled: (enabled: boolean) => { setInbound.run(enabled ? 1 : 0); for (const listener of accessChanged) listener(); },
    onRevoke(listener: (id: string) => void) { revoked.add(listener); },
    onAccessChange(listener: () => void) { accessChanged.add(listener); },
    onScopeChange(listener: (id: string, projects: string[]) => void) { scopeChanged.add(listener); },
    get(id: string) {
      const row = get.get(id);
      if (!row) throw new CmdError('INVALID_ARGUMENTS', '令牌不存在');
      return view(row);
    },
    list: () => list.all().map(view),
    issue(label: string, scope: Scope, policy: ApprovalPolicy = 'local') {
      const id = `ntk_${randomBytes(16).toString('hex')}`;
      const key = `oct_${randomBytes(32).toString('base64url')}`;
      issue.run(id, label, hash(key), new Date().toISOString(), policy);
      setScope(id, scope);
      return { token: view(get.get(id)), key };
    },
    setScope,
    setPolicy: (id: string, policy: ApprovalPolicy) => db.prepare('UPDATE node_tokens SET approval_policy = ? WHERE id = ?').run(policy, id),
    revoke(id: string) {
      const result = revoke.run(new Date().toISOString(), id);
      if (result.changes === 0) throw new CmdError('INVALID_ARGUMENTS', '令牌不存在');
      for (const listener of revoked) listener(id);
      return view(get.get(id));
    },
    verify(key: string) {
      const row = find.get(hash(key));
      return row ? view(row) : null;
    },
  };
}

export function registerNodeTokenCmds(add: Register, store: Store) {
  const tokens = store.nodeTokens;
  function validateScope(scope: Scope, retainedConnectors: readonly string[] = [], legacy = false) {
    if (!scopeKeys.some(kind => scope[kind].length)) throw new CmdError('INVALID_ARGUMENTS', '至少选择一个项目、连接器或应用');
    if (scope.projects.includes('*') && scope.projects.length !== 1) throw new CmdError('INVALID_ARGUMENTS', '全部项目不能和指定项目混用');
    const eligible: Record<keyof Scope, Set<string>> = {
      projects: new Set(['*', ...store.listProjects(legacy ? 'user' : undefined).map(project => project.id)]),
      connectors: new Set(['browser', ...store.listConnectors().map(extension => extension.name), ...retainedConnectors]),
      apps: new Set(store.listApps().map(service => service.name)),
    };
    for (const kind of scopeKeys) {
      if (scope[kind].some(object => !eligible[kind].has(object))) {
        throw new CmdError('INVALID_ARGUMENTS', '令牌范围包含不存在或不可选的对象');
      }
    }
  }

  const grant = z.union([
    z.strictObject({ projects: z.array(identifier).min(1), approval_policy: approvalPolicy.optional() }),
    z.strictObject({ scope: scopeSchema, approval_policy: approvalPolicy.optional() }),
  ]);
  const inputScope = (input: z.infer<typeof grant>): Scope => 'scope' in input ? input.scope : { projects: input.projects, connectors: [], apps: [] };

  add({
    name: TOKEN_ISSUE,
    description: '签发带对象范围的令牌，原值只在本次签发返回。',
    schema: z.union(grant.options.map(schema => schema.extend({ label: identifier.max(100) }))),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute(input) {
      const { label, approval_policy } = input;
      const scope = inputScope(input);
      return store.transaction(() => {
        validateScope(scope, [], 'scope' in input);
        return tokens.issue(label, scope, approval_policy);
      });
    },
  });
  add({
    name: 'account.token_list',
    description: '列出令牌及授权范围。',
    schema: z.strictObject({}),
    roles: ['user'], ownerOnly: true, risk: 'read',
    execute: () => ({ tokens: tokens.list() }),
  });
  add({
    name: 'account.token_update',
    description: '替换一枚有效令牌的授权范围。',
    schema: z.union(grant.options.map(schema => schema.extend({ id: identifier }))),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute(input) {
      const { id, approval_policy } = input;
      const scope = inputScope(input);
      return store.transaction(() => {
        const token = tokens.get(id);
        if (token.revoked_at !== null) throw new CmdError('INVALID_ARGUMENTS', '令牌已撤销');
        validateScope(scope, token.scope.connectors, 'scope' in input);
        if (approval_policy) tokens.setPolicy(id, approval_policy);
        tokens.setScope(id, scope);
        return { token: tokens.get(id) };
      });
    },
  });
  add({
    name: 'account.token_revoke',
    description: '撤销一枚令牌。',
    schema: z.strictObject({ id: identifier }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute: ({ id }) => ({ token: tokens.revoke(id) }),
  });
  add({
    name: NODE_ACCESS_GET,
    description: '读取节点入站开关。',
    schema: z.strictObject({}),
    roles: ['user'], ownerOnly: true, risk: 'read',
    execute: () => ({ enabled: tokens.inboundEnabled() }),
  });
  add({
    name: 'account.node_access_update',
    description: '设置节点入站开关。',
    schema: z.strictObject({ enabled: z.boolean() }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ enabled }) {
      tokens.setInboundEnabled(enabled);
      return { enabled };
    },
  });
}
