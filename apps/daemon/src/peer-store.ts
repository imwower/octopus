import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const peerState = z.enum(['running', 'waiting_approval', 'completed', 'failed', 'cancelled', 'uncertain']);
export const peerRun = z.object({
  delegation_id: z.uuid(), run_id: z.uuid(), project: z.string(), chain_id: z.uuid(), hops: z.int(),
  state: peerState, body: z.string(), from: z.string(), host: z.string(), channel: z.string(),
  request_id: z.string(), token_id: z.string().nullable(), message_id: z.int().nullable(),
  triggered_by: z.string().nullable().optional(),
  result: z.string().optional(), artifacts: z.array(z.string()).optional(),
});
export type PeerRun = z.infer<typeof peerRun>;
export const activePeerRun = (run: PeerRun) => run.state === 'running' || run.state === 'waiting_approval';

export function openPeerRuns(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS peer_runs (
    id TEXT PRIMARY KEY, token_id TEXT, sender TEXT NOT NULL, request_id TEXT NOT NULL,
    channel TEXT NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS peer_runs_request ON peer_runs (COALESCE(token_id, ''), sender, request_id);
  CREATE INDEX IF NOT EXISTS peer_runs_active ON peer_runs (active, channel);`);
  const byId = db.prepare('SELECT data FROM peer_runs WHERE id = ?');
  const byKey = db.prepare("SELECT data FROM peer_runs WHERE COALESCE(token_id, '') = ? AND sender = ? AND request_id = ?");
  const active = db.prepare('SELECT data FROM peer_runs WHERE active = 1');
  const byChannel = db.prepare('SELECT data FROM peer_runs WHERE channel = ? AND active = 1 AND token_id IS NOT NULL');
  const cancelChannel = db.prepare("UPDATE peer_runs SET active = 0, data = json_set(data, '$.state', 'cancelled') WHERE active = 1 AND channel = ?");
  const save = db.prepare(`INSERT INTO peer_runs VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET active = excluded.active, data = excluded.data`);
  const decode = (row: unknown) => peerRun.parse(JSON.parse(z.object({ data: z.string() }).parse(row).data));
  return {
    get(id: string) { const row = byId.get(id); return row && decode(row); },
    find(token: string | null, from: string, request: string) { const row = byKey.get(token ?? '', from, request); return row && decode(row); },
    active: () => active.all().map(decode),
    cancelChannel: (channel: string) => { cancelChannel.run(channel); },
    forChannel(channel: string) { const row = byChannel.get(channel); return row && decode(row); },
    save(run: PeerRun) { save.run(run.delegation_id, run.token_id, run.from, run.request_id, run.channel, activePeerRun(run) ? 1 : 0, JSON.stringify(run)); },
  };
}
