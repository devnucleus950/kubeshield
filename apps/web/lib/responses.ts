import 'server-only';
// Response requests in Postgres, as ks_web. The web app records what people ask and
// decide, and nothing else: it holds no cluster credentials and never calls Kubernetes.
// Every write is one transaction on one client that first names the acting user (SET
// LOCAL), so the database can check the move and write the audit row itself. Ages are
// judged by the database's clock.
import type pg from 'pg';
import { db, transaction, type Db } from './db';
import { log } from './log';
import type { AuditEvent, ResponseKind, ResponseStatus } from './response-types';
import { UUID_RE } from './schemas';

export const PAGE_SIZE = 50;
export const HEARTBEAT_STALE_SECONDS = 15;

/** A refusal to show the user, with its HTTP status. Never carries SQL. */
export class ResponseError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ResponseError';
  }
}

export const OWN_REQUEST = 'You asked for this, so someone else must approve it.';
export const NOT_WAITING = 'This request is no longer waiting for approval';
const notFound = () => new ResponseError(404, 'not_found', 'Not found');

/** What the database's own refusals mean to the person. */
function fromDatabase(err: unknown, actorId: string, requestId: string | null): unknown {
  const e = err as { code?: string; constraint?: string };
  if (e.code === 'KS001' || e.code === 'KS002' || e.code === 'KS003') {
    // The route should have caught this first: say so loudly.
    log.error({ sqlstate: e.code, actor_id: actorId, request_id: requestId }, 'THE DATABASE REFUSED a response change that the web app allowed');
    return e.code === 'KS002'
      ? new ResponseError(403, 'forbidden', 'You may not do that')
      : new ResponseError(409, 'conflict', 'This request has changed; reload the page');
  }
  if (e.code === '23505' && e.constraint === 'response_requests_one_open_isolate') {
    return new ResponseError(409, 'already_open', 'An isolation of this pod is already being handled');
  }
  if (e.code === '23505' && e.constraint === 'response_requests_one_live_undo') {
    return new ResponseError(409, 'already_undoing', 'An undo of this isolation already exists');
  }
  return err;
}

async function asUser<T>(actorId: string, requestId: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    return await transaction(db(), async (c) => {
      await c.query(`SELECT set_config('kubeshield.actor_id', $1, true)`, [actorId]);
      return fn(c);
    });
  } catch (err) {
    throw fromDatabase(err, actorId, requestId);
  }
}

export interface NewRequest {
  kind: 'alert' | 'isolate';
  incidentId: string;
  namespace: string;
  pod: string;
  podUid: string;
  reason: string;
}

const INSERT = `INSERT INTO response_requests (kind, undo_of, incident_id, target_namespace, target_pod, target_uid, reason, status, requested_by)
                VALUES ($1, $2, $3, $4, $5, $6, $7, 'planning', $8) RETURNING id`;

export async function createRequest(actorId: string, r: NewRequest): Promise<string> {
  return asUser(actorId, null, async (c) => {
    const { rows } = await c.query<{ id: string }>(INSERT, [r.kind, null, r.incidentId, r.namespace, r.pod, r.podUid, r.reason, actorId]);
    return rows[0]!.id;
  });
}

/** The undo's target is copied from the isolation: the browser sends only a reason. */
export async function createUndo(actorId: string, originalId: string, reason: string): Promise<string> {
  return asUser(actorId, originalId, async (c) => {
    const { rows } = await c.query<{ kind: string; status: string; incident_id: string; target_namespace: string; target_pod: string; target_uid: string | null }>(
      'SELECT kind, status, incident_id, target_namespace, target_pod, target_uid FROM response_requests WHERE id = $1',
      [originalId],
    );
    const o = rows[0];
    if (!o) throw notFound();
    if (o.kind !== 'isolate' || o.status !== 'done') throw new ResponseError(409, 'not_undoable', 'Only a finished isolation can be undone');
    const made = await c.query<{ id: string }>(INSERT, ['undo', originalId, o.incident_id, o.target_namespace, o.target_pod, o.target_uid, reason, actorId]);
    return made.rows[0]!.id;
  });
}

interface Locked {
  kind: ResponseKind;
  status: ResponseStatus;
  requested_by: string;
  target_pod: string;
  expired: boolean;
}

/** Reads the row and holds it until the transaction ends, so two people cannot both decide. */
async function lock(c: pg.PoolClient, id: string, ttlMinutes: number): Promise<Locked> {
  const { rows } = await c.query<Locked>(
    `SELECT kind, status, requested_by, target_pod, requested_at < now() - make_interval(mins => $2) AS expired
       FROM response_requests WHERE id = $1 FOR UPDATE`,
    [id, ttlMinutes],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** Four eyes, then status, then age. */
function mustBeDecidable(r: Locked, actorId: string): void {
  if (r.requested_by === actorId) throw new ResponseError(403, 'own_request', OWN_REQUEST);
  if (r.status === 'expired' || (r.status === 'awaiting_approval' && r.expired)) throw new ResponseError(409, 'expired', 'This request has expired');
  if (r.status !== 'awaiting_approval') throw new ResponseError(409, 'not_waiting', NOT_WAITING);
}

export async function approve(actorId: string, id: string, confirm: string | undefined, ttlMinutes: number): Promise<void> {
  await asUser(actorId, id, async (c) => {
    const r = await lock(c, id, ttlMinutes);
    mustBeDecidable(r, actorId);
    if (r.kind !== 'alert' && confirm !== r.target_pod) throw new ResponseError(400, 'confirm_mismatch', 'Type the pod name exactly to confirm');
    await c.query(`UPDATE response_requests SET status = 'approved', decided_by = $2 WHERE id = $1`, [id, actorId]);
  });
}

export async function reject(actorId: string, id: string, note: string, ttlMinutes: number): Promise<void> {
  await asUser(actorId, id, async (c) => {
    mustBeDecidable(await lock(c, id, ttlMinutes), actorId);
    await c.query(`UPDATE response_requests SET status = 'rejected', decided_by = $2, decision_note = $3 WHERE id = $1`, [id, actorId, note]);
  });
}

export async function cancel(actorId: string, id: string, ttlMinutes: number): Promise<void> {
  await asUser(actorId, id, async (c) => {
    const r = await lock(c, id, ttlMinutes);
    if (r.requested_by !== actorId) throw new ResponseError(403, 'not_requester', 'Only the person who asked can cancel it');
    if (r.status !== 'planning' && r.status !== 'awaiting_approval') throw new ResponseError(409, 'not_waiting', 'This request can no longer be cancelled');
    await c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]);
  });
}

// ---- reading ----

export interface RequestSummary {
  id: string;
  kind: ResponseKind;
  status: ResponseStatus;
  undo_of: string | null;
  incident_id: string;
  target_namespace: string;
  target_pod: string;
  requested_by: string;
  requested_by_email: string;
  requested_at: string;
  decided_by_email: string | null;
  decided_at: string | null;
  finished_at: string | null;
  /** When it expires if nothing happens; only while waiting for approval. */
  expires_at: string | null;
}

export interface RequestDetail extends RequestSummary {
  reason: string;
  plan: { summary?: string; steps?: string[]; objects?: { title: string; body: unknown }[] } | null;
  dry_run: { passed?: boolean; skipped?: boolean; reason?: string; calls?: { verb: string; resource: string; name: string; ok: boolean; status: number | null; message: string }[] } | null;
  plan_error: { code: string; message: string } | null;
  decision_note: string | null;
  result: { message?: string; code?: string; acknowledged?: boolean; notes?: string[] } | null;
  /** For a finished isolation: the undo that is open or done, if there is one. */
  live_undo: { id: string; status: ResponseStatus } | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

const SUMMARY = `r.id, r.kind, r.status, r.undo_of, r.incident_id, r.target_namespace, r.target_pod, r.requested_by,
  who.email AS requested_by_email, r.requested_at, decider.email AS decided_by_email, r.decided_at, r.finished_at,
  CASE WHEN r.status = 'awaiting_approval' THEN r.requested_at + make_interval(mins => $1) END AS expires_at`;
const FROM = `FROM response_requests r JOIN users who ON who.id = r.requested_by LEFT JOIN users decider ON decider.id = r.decided_by`;

/** A row as the driver returns it: times are Dates. */
type SummaryRow = Omit<RequestSummary, 'requested_at' | 'decided_at' | 'finished_at' | 'expires_at'> & {
  requested_at: Date;
  decided_at: Date | null;
  finished_at: Date | null;
  expires_at: Date | null;
};

function summary(r: SummaryRow): RequestSummary {
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    undo_of: r.undo_of,
    incident_id: r.incident_id,
    target_namespace: r.target_namespace,
    target_pod: r.target_pod,
    requested_by: r.requested_by,
    requested_by_email: r.requested_by_email,
    requested_at: iso(r.requested_at)!,
    decided_by_email: r.decided_by_email,
    decided_at: iso(r.decided_at),
    finished_at: iso(r.finished_at),
    expires_at: iso(r.expires_at),
  };
}

export interface ListFilter {
  status?: ResponseStatus;
  incident?: string;
  /** Cursor from the previous page: "<requested_at ISO>_<id>". */
  before?: string;
}

export function parseCursor(v: string): { at: string; id: string } | null {
  const [at, id, ...rest] = v.split('_');
  if (rest.length || !at || !id || !UUID_RE.test(id) || Number.isNaN(Date.parse(at))) return null;
  return { at, id };
}

/** Newest first, 50 a page. */
export async function listRequests(f: ListFilter, ttlMinutes: number, d: Db = db()): Promise<{ items: RequestSummary[]; next_before: string | null }> {
  const params: unknown[] = [ttlMinutes];
  const where: string[] = [];
  const add = (v: unknown) => `$${params.push(v)}`;
  if (f.status) where.push(`r.status = ${add(f.status)}`);
  if (f.incident) where.push(`r.incident_id = ${add(f.incident)}`);
  const cursor = f.before ? parseCursor(f.before) : null;
  if (cursor) where.push(`(date_trunc('milliseconds', r.requested_at), r.id) < (${add(cursor.at)}::timestamptz, ${add(cursor.id)}::uuid)`);
  const { rows } = await d.query<SummaryRow>(
    `SELECT ${SUMMARY} ${FROM} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY date_trunc('milliseconds', r.requested_at) DESC, r.id DESC LIMIT ${PAGE_SIZE + 1}`,
    params,
  );
  const items = rows.slice(0, PAGE_SIZE).map(summary);
  const last = items.at(-1);
  return { items, next_before: rows.length > PAGE_SIZE && last ? `${last.requested_at}_${last.id}` : null };
}

export async function getRequest(id: string, ttlMinutes: number, d: Db = db()): Promise<RequestDetail | null> {
  if (!UUID_RE.test(id)) return null;
  const { rows } = await d.query<SummaryRow & Pick<RequestDetail, 'reason' | 'plan' | 'dry_run' | 'plan_error' | 'decision_note' | 'result'> & { undo_id: string | null; undo_status: ResponseStatus }>(
    `SELECT ${SUMMARY}, r.reason, r.plan, r.dry_run, r.plan_error, r.decision_note, r.result,
            u.id AS undo_id, u.status AS undo_status
       ${FROM}
       LEFT JOIN response_requests u ON u.undo_of = r.id AND u.status NOT IN ('invalid', 'rejected', 'cancelled', 'expired', 'failed', 'simulated')
      WHERE r.id = $2`,
    [ttlMinutes, id.toLowerCase()],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...summary(r),
    reason: r.reason,
    plan: r.plan,
    dry_run: r.dry_run,
    plan_error: r.plan_error,
    decision_note: r.decision_note,
    result: r.result,
    live_undo: r.undo_id ? { id: r.undo_id, status: r.undo_status } : null,
  };
}

export interface AuditRow {
  id: string;
  request_id: string;
  at: string;
  actor_kind: 'user' | 'responder';
  actor_email: string | null;
  event: AuditEvent;
  from_status: ResponseStatus | null;
  to_status: ResponseStatus | null;
  detail: Record<string, unknown>;
}

const AUDIT = `SELECT a.id::text AS id, a.request_id, a.at, a.actor_kind, u.email AS actor_email, a.event, a.from_status, a.to_status, a.detail
                 FROM response_audit a LEFT JOIN users u ON u.id = a.actor_id`;
const auditRow = (r: Record<string, unknown>) => ({ ...r, at: iso(r.at as Date)! }) as unknown as AuditRow;

/** Every row of one request, in the order things happened. */
export async function trail(requestId: string, d: Db = db()): Promise<AuditRow[]> {
  const { rows } = await d.query(`${AUDIT} WHERE a.request_id = $1 ORDER BY a.id LIMIT 500`, [requestId]);
  return rows.map(auditRow);
}

/** The audit page: newest first, 50 a page; `before` is the last row id of the page above. */
export async function auditPage(f: { event?: AuditEvent; request?: string; before?: string }, d: Db = db()): Promise<{ items: AuditRow[]; next_before: string | null }> {
  const params: unknown[] = [];
  const where: string[] = [];
  const add = (v: unknown) => `$${params.push(v)}`;
  if (f.event) where.push(`a.event = ${add(f.event)}`);
  if (f.request) where.push(`a.request_id = ${add(f.request)}`);
  if (f.before) where.push(`a.id < ${add(f.before)}::bigint`);
  const { rows } = await d.query(`${AUDIT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.id DESC LIMIT ${PAGE_SIZE + 1}`, params);
  const items = rows.slice(0, PAGE_SIZE).map(auditRow);
  return { items, next_before: rows.length > PAGE_SIZE ? items.at(-1)!.id : null };
}

export interface ResponderState {
  state: 'on' | 'off' | 'offline';
  /** ISO time of the last heartbeat; null if it was never seen. */
  last_seen_at: string | null;
}

export async function responderState(d: Db = db()): Promise<ResponderState> {
  const { rows } = await d.query<{ last_seen_at: Date; execute_enabled: boolean; stale: boolean }>(
    `SELECT last_seen_at, execute_enabled, now() - last_seen_at > make_interval(secs => $1) AS stale FROM responder_heartbeat`,
    [HEARTBEAT_STALE_SECONDS],
  );
  const r = rows[0];
  if (!r) return { state: 'offline', last_seen_at: null };
  return { state: r.stale ? 'offline' : r.execute_enabled ? 'on' : 'off', last_seen_at: r.last_seen_at.toISOString() };
}

/** Requests a person could approve now. */
export async function awaitingCount(ttlMinutes: number, d: Db = db()): Promise<number> {
  const { rows } = await d.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM response_requests WHERE status = 'awaiting_approval' AND requested_at >= now() - make_interval(mins => $1)`,
    [ttlMinutes],
  );
  return rows[0]!.n;
}

/** "Acknowledged by A, approved by B": the finished alerts of an incident. */
export interface Acknowledgement {
  request_id: string;
  by: string;
  approved_by: string;
  at: string;
}

export async function incidentResponses(incidentId: string, ttlMinutes: number, d: Db = db()): Promise<{ items: RequestSummary[]; acknowledged: Acknowledgement | null }> {
  const { items } = await listRequests({ incident: incidentId }, ttlMinutes, d);
  const ack = [...items].reverse().find((r) => r.kind === 'alert' && r.status === 'done');
  return {
    items,
    acknowledged: ack ? { request_id: ack.id, by: ack.requested_by_email, approved_by: ack.decided_by_email ?? '', at: ack.finished_at ?? ack.requested_at } : null,
  };
}

/** What a polling page compares: a change here means "render again". */
export function signature(requests: readonly Pick<RequestSummary, 'id' | 'status'>[], extra = ''): string {
  return `${requests.map((r) => `${r.id}:${r.status}`).join('|')}#${extra}`;
}

/** The Responses page and GET /api/responses: one computation, so their signatures agree. */
export async function listView(f: ListFilter, ttlMinutes: number) {
  const [list, waiting, responder, awaiting] = await Promise.all([
    listRequests(f, ttlMinutes),
    listRequests({ status: 'awaiting_approval' }, ttlMinutes),
    responderState(),
    awaitingCount(ttlMinutes),
  ]);
  // While something waits, change once a minute so "expires in" stays right.
  const minute = waiting.items.length ? Math.floor(Date.now() / 60_000) : 0;
  return {
    items: list.items,
    next_before: list.next_before,
    waiting: waiting.items,
    responder,
    awaiting,
    signature: signature([...waiting.items, ...list.items], `${responder.state}/${awaiting}/${minute}`),
  };
}

/** The request page and GET /api/responses/[id]. */
export async function detailView(id: string, ttlMinutes: number) {
  const request = await getRequest(id, ttlMinutes);
  if (!request) return null;
  const [rows, responder] = await Promise.all([trail(request.id), responderState()]);
  return {
    request,
    trail: rows,
    responder,
    signature: signature([request], `${responder.state}/${rows.length}/${request.live_undo?.status ?? ''}`),
  };
}
