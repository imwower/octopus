// conductor 接入授权：为对端节点签发独立长期 token，绑定稳定 nodeId。落盘只存 SHA-256 哈希，原值只在签发时返回一次。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CmdError } from '@octopus/catalog';
import { ensurePrivateDir, writePrivate } from './state.ts';

export const nodeIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'nodeId 须为 1-128 位字母、数字或 . _ : -');
export const nameSchema = z.string().trim().min(1).max(100);
const recordSchema = z.strictObject({
  id: z.string(),
  node_id: nodeIdSchema,
  name: nameSchema,
  token_hash: z.string().regex(/^[0-9a-f]{64}$/),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});
const fileSchema = z.strictObject({ grants: z.array(recordSchema) });
type Record = z.infer<typeof recordSchema>;

export type ConductorGrant = Omit<Record, 'token_hash'>;

const hash = (token: string) => createHash('sha256').update(token).digest();

export function openConductorAuth(dir: string) {
  const file = join(dir, 'conductor-grants.json');
  const read = () => existsSync(file) ? fileSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).grants : [];
  const write = (grants: Record[]) => {
    ensurePrivateDir(dir);
    writePrivate(file, JSON.stringify({ grants }, null, 2));
  };
  const publicView = ({ token_hash: _, ...grant }: Record): ConductorGrant => grant;

  return {
    // 原值只在这里返回；更换授权就是再签发一枚，再撤销旧的。
    issue(input: { nodeId: string; name: string }) {
      const nodeId = nodeIdSchema.parse(input.nodeId);
      const name = nameSchema.parse(input.name);
      const token = `ocn_${randomBytes(32).toString('base64url')}`;
      const record: Record = {
        id: `grant_${randomBytes(8).toString('hex')}`, node_id: nodeId, name,
        token_hash: hash(token).toString('hex'), created_at: new Date().toISOString(), last_used_at: null, revoked_at: null,
      };
      write([...read(), record]);
      return { grant: publicView(record), token };
    },
    list(): ConductorGrant[] {
      return read().map(publicView);
    },
    // token 无效、已撤销或绑定的节点与声明不符都返回 null；成功时记录最近使用。
    verify(token: string, claimedNodeId: string): ConductorGrant | null {
      const digest = hash(token);
      const grants = read();
      const found = grants.find(grant => timingSafeEqual(Buffer.from(grant.token_hash, 'hex'), digest));
      if (!found || found.revoked_at !== null || found.node_id !== claimedNodeId) return null;
      found.last_used_at = new Date().toISOString();
      write(grants);
      return publicView(found);
    },
    revoke(id: string): ConductorGrant {
      const grants = read();
      const found = grants.find(grant => grant.id === id);
      if (!found) throw new CmdError('INVALID_ARGUMENTS', '接入授权不存在');
      found.revoked_at ??= new Date().toISOString();
      write(grants);
      return publicView(found);
    },
  };
}

export type ConductorAuth = ReturnType<typeof openConductorAuth>;
