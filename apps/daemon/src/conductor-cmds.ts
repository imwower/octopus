// conductor 接入授权 cmd：签发、列出、撤销对端节点的接入授权（design.md 第 6.8 节）。
// 设置类操作，只给 user（第 7 节）；token 原值只在签发的这次结果里出现。
import { z } from 'zod';
import { nameSchema, nodeIdSchema, type ConductorAuth } from './conductor-auth.ts';
import type { Register } from './index.ts';

export const GRANT_ISSUE = 'token.grant_issue';

export function registerGrantTokenCmds(add: Register, auth: ConductorAuth) {
  const id = z.strictObject({ id: z.string().trim().min(1) });
  add({
    name: GRANT_ISSUE,
    description: '为对端节点签发接入授权 token，绑定它的稳定节点 ID。token 原值只在这次结果里出现，请立即交给对方保存；丢失后撤销这枚再重新签发。',
    schema: z.strictObject({ node_id: nodeIdSchema, name: nameSchema }),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ node_id, name }) {
      return auth.issue({ nodeId: node_id, name });
    },
  });
  add({
    name: 'token.grant_list',
    description: '列出接入授权的节点、状态和最近使用时间，不返回 token 原值和校验哈希。',
    schema: z.strictObject({}),
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute() {
      return { grants: auth.list() };
    },
  });
  add({
    name: 'token.grant_revoke',
    description: '撤销一枚接入授权，对方节点的 token 立即失效。',
    schema: id,
    roles: ['user'], ownerOnly: true, risk: 'internal',
    execute({ id }) {
      return { grant: auth.revoke(id) };
    },
  });
}
