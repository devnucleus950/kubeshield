// Test helper for Phase 5 (used by the database, responder and web tests): connections as
// the real roles on a test database, users, and requests moved to any status by LEGAL
// moves only (the triggers refuse anything else, even from a test).
import { randomUUID } from 'node:crypto';
import pg from 'pg';

export const RESPONSE_TEST_DB = 'kubeshield_test';

function withDb(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

export interface Settings {
  [name: string]: string;
}

/** One transaction on one client, with the actor (and expiry limits) set LOCAL to it. */
export async function asActor<T>(pool: pg.Pool, actor: string | null, fn: (c: pg.PoolClient) => Promise<T>, settings: Settings = {}): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (actor !== null) await c.query(`SELECT set_config('kubeshield.actor_id', $1, true)`, [actor]);
    for (const [k, v] of Object.entries(settings)) await c.query('SELECT set_config($1, $2, true)', [`kubeshield.${k}`, v]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/** With these limits at zero, any earlier request or approval is old enough to expire. */
export const EXPIRE_NOW: Settings = { request_ttl_seconds: '0', approved_max_age_seconds: '0' };

export interface RequestFields {
  kind?: 'alert' | 'isolate' | 'undo';
  undoOf?: string | null;
  incidentId?: string;
  namespace?: string;
  pod?: string;
  uid?: string | null;
  reason?: string;
  status?: string;
  by?: string;
}

export function responseFixture(databaseName = RESPONSE_TEST_DB) {
  const admin = new pg.Pool({ connectionString: withDb(process.env.DATABASE_URL!, databaseName), max: 3 });
  const web = new pg.Pool({ connectionString: withDb(process.env.WEB_DATABASE_URL!, databaseName), max: 4 });
  const responder = new pg.Pool({ connectionString: withDb(process.env.RESPONDER_DATABASE_URL!, databaseName), max: 4 });
  const tag = randomUUID().slice(0, 8);
  const userIds: string[] = [];

  async function user(name: string, role: 'viewer' | 'analyst' | 'admin', status = 'active'): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, status) VALUES ($1, '$argon2id$test', $2, $3) RETURNING id`,
      [`${name}-${tag}@response-test.example`, role, status],
    );
    userIds.push(rows[0]!.id);
    return rows[0]!.id;
  }

  /** INSERT as ks_web, the way the route does it. `actor` defaults to the requester. */
  async function insert(f: RequestFields & { by: string }, actor: string | null = f.by): Promise<string> {
    return asActor(web, actor, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO response_requests (kind, undo_of, incident_id, target_namespace, target_pod, target_uid, reason, status, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          f.kind ?? 'isolate',
          f.undoOf ?? null,
          f.incidentId ?? randomUUID(),
          f.namespace ?? 'payments',
          f.pod ?? `pod-${randomUUID().slice(0, 12)}`,
          f.uid === undefined ? randomUUID() : f.uid,
          f.reason ?? 'a reason that is long enough',
          f.status ?? 'planning',
          f.by,
        ],
      );
      return rows[0]!.id;
    });
  }

  const PLAN = JSON.stringify({ steps: ['test'] });
  const DRY = JSON.stringify({ passed: true, calls: [] });

  const plan = (id: string) =>
    asActor(responder, 'responder', (c) => c.query(`UPDATE response_requests SET status = 'awaiting_approval', plan = $2, dry_run = $3 WHERE id = $1`, [id, PLAN, DRY]));
  const approve = (id: string, adminId: string) =>
    asActor(web, adminId, (c) => c.query(`UPDATE response_requests SET status = 'approved', decided_by = $2 WHERE id = $1`, [id, adminId]));
  const execute = (id: string) => asActor(responder, 'responder', (c) => c.query(`UPDATE response_requests SET status = 'executing', claimed_at = now() WHERE id = $1`, [id]), { approved_max_age_seconds: '300' });
  const finish = (id: string, status: 'done' | 'failed' | 'simulated', result: unknown = {}, inverse: unknown = null) =>
    asActor(responder, 'responder', (c) =>
      c.query(`UPDATE response_requests SET status = $2, finished_at = now(), result = $3, inverse = $4 WHERE id = $1`, [id, status, JSON.stringify(result), inverse === null ? null : JSON.stringify(inverse)]),
    );

  /** Takes a new request (status planning) to `status` by legal moves. */
  async function advance(id: string, status: string, who: { requester: string; approver: string }): Promise<void> {
    if (status === 'planning') return;
    if (status === 'cancelled') {
      await asActor(web, who.requester, (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]));
      return;
    }
    if (status === 'invalid') {
      await asActor(responder, 'responder', (c) => c.query(`UPDATE response_requests SET status = 'invalid', plan_error = '{"code":"pod_not_found","message":"gone"}' WHERE id = $1`, [id]));
      return;
    }
    if (status === 'expired') {
      await asActor(responder, 'responder', (c) => c.query(`UPDATE response_requests SET status = 'expired' WHERE id = $1`, [id]), EXPIRE_NOW);
      return;
    }
    await plan(id);
    if (status === 'awaiting_approval') return;
    if (status === 'rejected') {
      await asActor(web, who.approver, (c) => c.query(`UPDATE response_requests SET status = 'rejected', decided_by = $2, decision_note = 'no' WHERE id = $1`, [id, who.approver]));
      return;
    }
    await approve(id, who.approver);
    if (status === 'approved') return;
    await execute(id);
    if (status === 'executing') return;
    await finish(id, status as 'done' | 'failed' | 'simulated');
  }

  const row = async (id: string) => (await admin.query('SELECT * FROM response_requests WHERE id = $1', [id])).rows[0];
  const trail = async (id: string) => (await admin.query('SELECT * FROM response_audit WHERE request_id = $1 ORDER BY id', [id])).rows;

  /** Removes everything this fixture's users created, then the users. */
  async function cleanup(): Promise<void> {
    if (userIds.length) {
      const ids = (await admin.query<{ id: string }>('SELECT id FROM response_requests WHERE requested_by = ANY($1)', [userIds])).rows.map((r) => r.id);
      if (ids.length) {
        await admin.query('DELETE FROM response_audit WHERE request_id = ANY($1)', [ids]);
        await admin.query('DELETE FROM response_requests WHERE undo_of = ANY($1)', [ids]);
        await admin.query('DELETE FROM response_requests WHERE id = ANY($1)', [ids]);
      }
      await admin.query('DELETE FROM user_audit WHERE target_id = ANY($1) OR actor_id = ANY($1)', [userIds]);
      await admin.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
    }
    await Promise.all([admin.end(), web.end(), responder.end()]);
  }

  return { admin, web, responder, tag, user, insert, plan, approve, execute, finish, advance, row, trail, cleanup };
}
export type ResponseFixture = ReturnType<typeof responseFixture>;
