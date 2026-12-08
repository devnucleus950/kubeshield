// Everything the responder does in Postgres, as ks_responder. Every change to a request
// runs in one transaction that first names the actor (SET LOCAL). Ages are judged by the
// database's clock only.
//
// Claims: claimed_at is the lease. Its exact value is the claim's proof, so a responder
// that was overtaken (stuck for too long) can no longer write anything.
import pg from 'pg';
import type { ResponseKind } from '@kubeshield/shared';
import type { CallRecord, ResponseRow } from './types.js';

export interface Limits {
  requestTtlSeconds: number;
  approvedMaxAgeSeconds: number;
  staleSeconds: number;
}

const COLUMNS = `id, kind, undo_of, incident_id, target_namespace, target_pod, target_uid, status, requested_by, decided_by, plan, inverse, claimed_at::text AS claim`;

export function responderPool(connectionString: string, max = 4): pg.Pool {
  return new pg.Pool({ connectionString, max, statement_timeout: 10_000, connectionTimeoutMillis: 5000 });
}

export class ResponderDb {
  constructor(
    private readonly pool: pg.Pool,
    private readonly limits: Limits,
  ) {}

  private async asResponder<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('kubeshield.actor_id', 'responder', true),
                set_config('kubeshield.request_ttl_seconds', $1, true),
                set_config('kubeshield.approved_max_age_seconds', $2, true)`,
        [String(this.limits.requestTtlSeconds), String(this.limits.approvedMaxAgeSeconds)],
      );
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

  async heartbeat(executeEnabled: boolean, version: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO responder_heartbeat (id, last_seen_at, execute_enabled, version) VALUES (true, now(), $1, $2)
       ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), execute_enabled = excluded.execute_enabled, version = excluded.version`,
      [executeEnabled, version],
    );
  }

  /** Requests not approved in time, and approvals not started in time. */
  async expire(): Promise<string[]> {
    return this.asResponder(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `UPDATE response_requests SET status = 'expired'
          WHERE (status IN ('planning', 'awaiting_approval') AND requested_at < now() - make_interval(secs => $1))
             OR (status = 'approved' AND decided_at < now() - make_interval(secs => $2))
        RETURNING id`,
        [this.limits.requestTtlSeconds, this.limits.approvedMaxAgeSeconds],
      );
      return rows.map((r) => r.id);
    });
  }

  /** Takes the oldest matching row that no other responder holds, in one statement. */
  private async claim(where: string, set: string, kinds: ResponseKind[], skip: string[], params: unknown[]): Promise<ResponseRow | null> {
    return this.asResponder(async (c) => {
      const found = await c.query<{ id: string }>(
        `SELECT id FROM response_requests
          WHERE ${where} AND kind = ANY($1) AND NOT (id = ANY($2::uuid[]))
          ORDER BY requested_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [kinds, skip, ...params],
      );
      if (!found.rows[0]) return null;
      const { rows } = await c.query<ResponseRow>(`UPDATE response_requests SET ${set} WHERE id = $1 RETURNING ${COLUMNS}`, [found.rows[0].id]);
      return rows[0] ?? null;
    });
  }

  claimPlanning(kinds: ResponseKind[], skip: string[]): Promise<ResponseRow | null> {
    return this.claim(
      `status = 'planning' AND (claimed_at IS NULL OR claimed_at < now() - make_interval(secs => $3)) AND requested_at >= now() - make_interval(secs => $4)`,
      'claimed_at = clock_timestamp()',
      kinds,
      skip,
      [this.limits.staleSeconds, this.limits.requestTtlSeconds],
    );
  }

  /** approved -> executing. */
  claimApproved(kinds: ResponseKind[], skip: string[]): Promise<ResponseRow | null> {
    return this.claim(
      `status = 'approved' AND decided_at >= now() - make_interval(secs => $3)`,
      `status = 'executing', claimed_at = clock_timestamp()`,
      kinds,
      skip,
      [this.limits.approvedMaxAgeSeconds],
    );
  }

  /** A row left in executing (crash, lost connection): take it over. */
  claimStale(kinds: ResponseKind[], skip: string[]): Promise<ResponseRow | null> {
    return this.claim(`status = 'executing' AND claimed_at < now() - make_interval(secs => $3)`, 'claimed_at = clock_timestamp()', kinds, skip, [
      this.limits.staleSeconds,
    ]);
  }

  /** Keeps the lease while working. false: someone else has the row, or it moved on. */
  async renew(row: ResponseRow): Promise<boolean> {
    return this.asResponder(async (c) => {
      const { rows } = await c.query<{ claim: string }>(
        `UPDATE response_requests SET claimed_at = clock_timestamp()
          WHERE id = $1 AND status = $2 AND claimed_at = $3::timestamptz RETURNING claimed_at::text AS claim`,
        [row.id, row.status, row.claim],
      );
      if (rows[0]) row.claim = rows[0].claim;
      return rows.length === 1;
    });
  }

  /** Gives a planning row back at once (the cluster could not be asked). */
  async release(row: ResponseRow): Promise<void> {
    await this.asResponder((c) =>
      c.query(`UPDATE response_requests SET claimed_at = NULL WHERE id = $1 AND status = 'planning' AND claimed_at = $2::timestamptz`, [row.id, row.claim]),
    );
  }

  async planned(row: ResponseRow, o: { plan: unknown; dryRun: unknown; targetUid?: string }): Promise<boolean> {
    return this.asResponder(async (c) => {
      const r = await c.query(
        `UPDATE response_requests SET status = 'awaiting_approval', plan = $3, dry_run = $4, target_uid = coalesce(target_uid, $5)
          WHERE id = $1 AND status = 'planning' AND claimed_at = $2::timestamptz`,
        [row.id, row.claim, JSON.stringify(o.plan), JSON.stringify(o.dryRun), o.targetUid ?? null],
      );
      return r.rowCount === 1;
    });
  }

  async invalid(row: ResponseRow, error: { code: string; message: string }, dryRun?: unknown): Promise<boolean> {
    return this.asResponder(async (c) => {
      const r = await c.query(
        `UPDATE response_requests SET status = 'invalid', plan_error = $3, dry_run = $4
          WHERE id = $1 AND status = 'planning' AND claimed_at = $2::timestamptz`,
        [row.id, row.claim, JSON.stringify(error), dryRun === undefined ? null : JSON.stringify(dryRun)],
      );
      return r.rowCount === 1;
    });
  }

  async finish(row: ResponseRow, status: 'done' | 'failed' | 'simulated', result: unknown, inverse: unknown): Promise<boolean> {
    return this.asResponder(async (c) => {
      const r = await c.query(
        `UPDATE response_requests SET status = $3, finished_at = now(), result = $4, inverse = $5
          WHERE id = $1 AND status = 'executing' AND claimed_at = $2::timestamptz`,
        [row.id, row.claim, status, JSON.stringify(result), inverse === null || inverse === undefined ? null : JSON.stringify(inverse)],
      );
      return r.rowCount === 1;
    });
  }

  /** One k8s_call row. The database refuses any other kind of row from this role. */
  async recordCall(requestId: string, call: CallRecord): Promise<void> {
    await this.pool.query(`INSERT INTO response_audit (request_id, actor_kind, event, detail) VALUES ($1, 'responder', 'k8s_call', $2)`, [
      requestId,
      JSON.stringify(call),
    ]);
  }

  async request(id: string): Promise<ResponseRow | null> {
    const { rows } = await this.pool.query<ResponseRow>(`SELECT ${COLUMNS} FROM response_requests WHERE id = $1`, [id]);
    return rows[0] ?? null;
  }

  async approverStillValid(row: ResponseRow): Promise<boolean> {
    if (!row.decided_by || row.decided_by === row.requested_by) return false;
    const { rows } = await this.pool.query<{ role: string; status: string }>('SELECT role, status FROM users WHERE id = $1', [row.decided_by]);
    return rows[0]?.role === 'admin' && rows[0]?.status === 'active';
  }
}
