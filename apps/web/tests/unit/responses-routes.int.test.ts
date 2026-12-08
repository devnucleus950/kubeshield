// The response routes, called directly (no proxy in front) as signed out, viewer, analyst
// and admin, connected as ks_web to kubeshield_test. The responder's part is played by
// legal moves as ks_responder.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asActor, EXPIRE_NOW } from '../../../../tools/migrate/src/responses-testdb';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, withDb, type TestUsers } from './auth-helpers';
import { fakeApi, fakeState, fixtures } from './fake-api';

useTestSettings({ LOGIN_IP_MAX_FAILURES: '10000', RESPONSE_REQUEST_TTL_MINUTES: '30' });
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const session = await import('../../app/api/session/route');
const collection = await import('../../app/api/responses/route');
const one = await import('../../app/api/responses/[id]/route');
const approveRoute = await import('../../app/api/responses/[id]/approve/route');
const rejectRoute = await import('../../app/api/responses/[id]/reject/route');
const cancelRoute = await import('../../app/api/responses/[id]/cancel/route');
const undoRoute = await import('../../app/api/responses/[id]/undo/route');
const lib = await import('../../lib/responses');
const { db } = await import('../../lib/db');

const incident = fixtures.killChain;
const REASON = 'Credential theft in progress on this pod';

let admin: pg.Pool;
let responder: pg.Pool;
let users: TestUsers;
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
let logs: string[] = [];

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')));
  admin = adminPool();
  responder = new pg.Pool({ connectionString: withDb(process.env.RESPONDER_DATABASE_URL!), max: 2 });
  users = testUsers(admin, 'web-responses-test.example');
  for (const [name, role] of [['vic', 'viewer'], ['ana', 'analyst'], ['abe', 'analyst'], ['ada', 'admin'], ['bob', 'admin']] as const) {
    ids[name] = await users.make(name, role);
    const r = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email(name), password: 'correct horse battery' } }));
    cookies[name] = sessionFrom(r)!;
  }
});

/** No request of an earlier case stays open (so the one-open-isolate rule starts clean). */
beforeEach(async () => {
  logs = [];
  fakeState.fail = null;
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query(`UPDATE response_requests SET status = 'cancelled' WHERE status IN ('planning', 'awaiting_approval', 'approved', 'executing')`);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await responder.end();
  await db().end();
});

type Who = 'vic' | 'ana' | 'abe' | 'ada' | 'bob' | null;
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (path: string, who: Who, body?: unknown, o: { origin?: string | null } = {}) =>
  req(path, { method: 'POST', body, cookie: who ? cookies[who] : null, ...o });

const create = (who: Who, body: unknown = { incidentId: incident.id, kind: 'isolate', reason: REASON }, o = {}) => collection.POST(post('/api/responses', who, body, o));
const approve = (who: Who, id: string, body: unknown = { confirm: incident.pod }, o = {}) => approveRoute.POST(post(`/api/responses/${id}/approve`, who, body, o), context(id));
const reject = (who: Who, id: string, body: unknown = { note: 'not enough evidence' }, o = {}) => rejectRoute.POST(post(`/api/responses/${id}/reject`, who, body, o), context(id));
const cancel = (who: Who, id: string, o = {}) => cancelRoute.POST(post(`/api/responses/${id}/cancel`, who, undefined, o), context(id));
const undo = (who: Who, id: string, body: unknown = { reason: REASON }, o = {}) => undoRoute.POST(post(`/api/responses/${id}/undo`, who, body, o), context(id));
const detail = (who: Who, id: string) => one.GET(req(`/api/responses/${id}`, { cookie: who ? cookies[who] : null }), context(id));
const list = (who: Who, query = '') => collection.GET(req(`/api/responses${query}`, { cookie: who ? cookies[who] : null }));

const row = async (id: string) => (await admin.query('SELECT * FROM response_requests WHERE id = $1', [id])).rows[0];
const count = async () => (await admin.query('SELECT count(*)::int AS n FROM response_requests')).rows[0].n as number;
const events = async (id: string) => (await admin.query('SELECT event FROM response_audit WHERE request_id = $1 ORDER BY id', [id])).rows.map((r) => r.event as string);
const asResponder = (sql: string, id: string, settings = {}) => asActor(responder, 'responder', (c) => c.query(sql, [id]), { approved_max_age_seconds: '300', ...settings });
const planned = (id: string) => asResponder(`UPDATE response_requests SET status = 'awaiting_approval', plan = '{"steps":["s"]}', dry_run = '{"passed":true}' WHERE id = $1`, id);
async function done(id: string) {
  await asResponder(`UPDATE response_requests SET status = 'executing', claimed_at = now() WHERE id = $1`, id);
  await asResponder(`UPDATE response_requests SET status = 'done', finished_at = now(), result = '{"message":"ok"}' WHERE id = $1`, id);
}

async function waiting(who: Who = 'ana', kind: 'alert' | 'isolate' = 'isolate'): Promise<string> {
  const r = await create(who, { incidentId: incident.id, kind, reason: REASON });
  expect(r.status).toBe(201);
  const { id } = await r.json();
  await planned(id);
  return id;
}

describe('POST /api/responses', () => {
  it('the target pod, namespace and UID come from the incident; the row starts in planning', async () => {
    const r = await create('ana');
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const { id } = await r.json();
    expect(await row(id)).toMatchObject({
      status: 'planning',
      kind: 'isolate',
      incident_id: incident.id,
      target_namespace: incident.namespace,
      target_pod: incident.pod,
      target_uid: incident.pod_uid,
      reason: REASON,
      requested_by: ids.ana,
    });
    expect(await events(id)).toEqual(['requested']);
    expect((await create('ada', { incidentId: incident.id, kind: 'alert', reason: REASON })).status).toBe(201);
  });

  it('signed out 401; a viewer 404 (drill 3); a foreign or missing Origin 403; nothing inserted', async () => {
    const before = await count();
    expect((await create(null)).status).toBe(401);
    expect((await create('vic')).status).toBe(404);
    for (const origin of ['https://evil.example', null]) expect((await create('ana', undefined, { origin })).status).toBe(403);
    expect(await count()).toBe(before);
  });

  it('any extra key is refused: the browser never picks the target (drill 4)', async () => {
    const before = await count();
    const good = { incidentId: incident.id, kind: 'isolate', reason: REASON };
    for (const extra of [{ pod: 'other-pod' }, { namespace: 'kube-system' }, { target_pod: 'x' }, { podUid: randomUUID() }, { status: 'approved' }, { requested_by: ids.ada }]) {
      expect((await create('ana', { ...good, ...extra })).status, JSON.stringify(extra)).toBe(400);
    }
    for (const bad of [{ ...good, kind: 'undo' }, { ...good, kind: 'terminate' }, { ...good, reason: 'short' }, { ...good, reason: 'x'.repeat(501) }, { ...good, incidentId: 'abc' }, 'not json', {}]) {
      expect((await create('ana', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await count()).toBe(before);
  });

  it('an unknown incident 404, a merged one 409, the read API down 503', async () => {
    expect((await create('ana', { incidentId: randomUUID(), kind: 'alert', reason: REASON })).status).toBe(404);
    expect((await create('ana', { incidentId: 'aaaaaaaa-0000-4000-8000-000000000001', kind: 'alert', reason: REASON })).status).toBe(409);
    fakeState.fail = 'unavailable';
    expect((await create('ana')).status).toBe(503);
  });

  it('a second open isolation of the same pod is 409', async () => {
    expect((await create('ana')).status).toBe(201);
    const second = await create('abe');
    expect(second.status).toBe(409);
    expect((await second.json()).error.message).toBe('An isolation of this pod is already being handled');
  });
});

describe('approve', () => {
  it('another admin, with the pod name typed exactly', async () => {
    const id = await waiting();
    for (const confirm of [undefined, '', 'wrong', ` ${incident.pod}`, incident.pod!.toUpperCase()]) {
      const r = await approve('ada', id, confirm === undefined ? {} : { confirm });
      expect(r.status, String(confirm)).toBe(400);
    }
    expect((await row(id)).status).toBe('awaiting_approval');
    expect((await approve('ada', id)).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'approved', decided_by: ids.ada });
    expect(await events(id)).toEqual(['requested', 'planned', 'approved']);
  });

  it('an alert needs no typed name', async () => {
    expect((await approve('ada', await waiting('ana', 'alert'), {})).status).toBe(200);
  });

  it('your own request: 403 with the plain message; the database refuses it too (drill 2)', async () => {
    const id = await waiting('ada');
    const r = await approve('ada', id);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe('You asked for this, so someone else must approve it.');
    expect((await reject('ada', id)).status).toBe(403);
    await expect(
      asActor(db(), ids.ada!, (c) => c.query(`UPDATE response_requests SET status = 'approved', decided_by = $2 WHERE id = $1`, [id, ids.ada])),
    ).rejects.toMatchObject({ code: 'KS002' });
    expect((await row(id)).status).toBe('awaiting_approval');
  });

  it('an analyst gets 404 and nothing changes (drill 1); a viewer 404; signed out 401', async () => {
    const id = await waiting();
    for (const who of ['abe', 'ana', 'vic'] as const) {
      expect((await approve(who, id)).status, who).toBe(404);
      expect((await reject(who, id)).status, who).toBe(404);
    }
    expect((await approve(null, id)).status).toBe(401);
    expect((await approve('ada', id, undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await approve('ada', id, { confirm: incident.pod, status: 'done' })).status).toBe(400);
    expect((await row(id)).status).toBe('awaiting_approval');
  });

  it('two admins at the same moment: one 200, one 409, one approval in the trail (drill 15)', async () => {
    for (let round = 0; round < 5; round++) {
      const id = await waiting();
      const [x, y] = await Promise.all([approve('ada', id), approve('bob', id)]);
      expect([x.status, y.status].sort()).toEqual([200, 409]);
      expect((await events(id)).filter((e) => e === 'approved')).toHaveLength(1);
      await asResponder(`UPDATE response_requests SET status = 'expired' WHERE id = $1`, id, { approved_max_age_seconds: '0' });
    }
  });

  it('wrong status 409; unknown or malformed id 404', async () => {
    const id = (await (await create('ana')).json()).id;
    const early = await approve('ada', id);
    expect(early.status).toBe(409);
    expect((await early.json()).error.message).toBe('This request is no longer waiting for approval');
    expect((await approve('ada', randomUUID())).status).toBe(404);
    expect((await approve('ada', 'not-a-uuid')).status).toBe(404);
  });

  it('past its time limit: 409 even before the responder has swept it, and after (drill 14)', async () => {
    const id = await waiting();
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE response_requests SET requested_at = now() - interval '31 minutes' WHERE id = $1`, [id]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const late = await approve('ada', id);
    expect(late.status).toBe(409);
    expect((await late.json()).error.message).toBe('This request has expired');
    expect((await row(id)).status).toBe('awaiting_approval');
    await asResponder(`UPDATE response_requests SET status = 'expired' WHERE id = $1`, id, EXPIRE_NOW);
    expect((await approve('ada', id)).status).toBe(409);
  });
});

describe('reject and cancel', () => {
  it('a rejection needs a note', async () => {
    const id = await waiting();
    for (const body of [{}, { note: '' }, { note: '   ' }, { note: 'x'.repeat(501) }, { note: 'ok', extra: 1 }]) {
      expect((await reject('ada', id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await reject('ada', id)).status).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'rejected', decided_by: ids.ada, decision_note: 'not enough evidence' });
    expect((await reject('bob', id)).status).toBe(409);
  });

  it('only the requester cancels, while planning or waiting', async () => {
    const id = await waiting();
    const other = await cancel('abe', id);
    expect(other.status).toBe(403);
    expect((await cancel('ada', id)).status).toBe(403);
    expect((await cancel('vic', id)).status).toBe(404);
    expect((await cancel(null, id)).status).toBe(401);
    expect((await cancel('ana', id, { origin: null })).status).toBe(403);
    expect((await cancel('ana', id)).status).toBe(200);
    expect((await row(id)).status).toBe('cancelled');
    expect((await cancel('ana', id)).status).toBe(409);
    const planning = (await (await create('ana')).json()).id;
    expect((await cancel('ana', planning)).status).toBe(200);
  });
});

describe('undo', () => {
  it('only for a finished isolation, once; the target is copied from it', async () => {
    const id = await waiting();
    expect((await undo('ana', id)).status).toBe(409);
    await approve('ada', id);
    await done(id);
    expect((await undo('vic', id)).status).toBe(404);
    expect((await undo(null, id)).status).toBe(401);
    expect((await undo('ana', id, { reason: REASON, pod: 'x' })).status).toBe(400);
    expect((await undo('ana', id, { reason: 'short' })).status).toBe(400);
    expect((await undo('ana', randomUUID())).status).toBe(404);
    const r = await undo('abe', id);
    expect(r.status).toBe(201);
    const made = (await r.json()).id;
    expect(await row(made)).toMatchObject({ kind: 'undo', undo_of: id, target_pod: incident.pod, target_uid: incident.pod_uid, requested_by: ids.abe, status: 'planning' });
    expect((await undo('ana', id)).status).toBe(409);
    const shown = await (await detail('vic', id)).json();
    expect(shown.request.live_undo).toEqual({ id: made, status: 'planning' });
    expect((await approve('abe', made)).status).toBe(404);
  });
});

describe('reading', () => {
  it('every signed-in role sees the request, its trail and the responder state', async () => {
    const id = await waiting();
    expect((await detail(null, id)).status).toBe(401);
    expect((await list(null)).status).toBe(401);
    for (const who of ['vic', 'ana', 'ada'] as const) {
      const body = await (await detail(who, id)).json();
      expect(body.request).toMatchObject({ id, requested_by_email: users.email('ana'), reason: REASON, status: 'awaiting_approval' });
      expect(Date.parse(body.request.expires_at) - Date.parse(body.request.requested_at)).toBe(30 * 60_000);
      expect(body.trail.map((a: { event: string }) => a.event)).toEqual(['requested', 'planned']);
      expect(['on', 'off', 'offline']).toContain(body.responder.state);
      const all = await (await list(who)).json();
      expect(all.items[0].id).toBe(id);
      expect(all.awaiting).toBe(1);
    }
    expect((await detail('ana', randomUUID())).status).toBe(404);
  });

  it('filters by status and incident; unknown or repeated parameters are 400', async () => {
    const id = await waiting();
    expect((await (await list('vic', '?status=awaiting_approval')).json()).items.map((r: { id: string }) => r.id)).toEqual([id]);
    expect((await (await list('vic', `?incident=${incident.id}`)).json()).items[0].id).toBe(id);
    expect((await (await list('vic', `?incident=${randomUUID()}`)).json()).items).toEqual([]);
    for (const q of ['?status=pending', '?incident=x', '?nope=1', '?status=done&status=done', '?before=garbage']) expect((await list('vic', q)).status, q).toBe(400);
  });

  it('pages of 50, newest first, without repeats', async () => {
    for (let i = 0; i < 55; i++) await create('ana', { incidentId: incident.id, kind: 'alert', reason: REASON });
    const first = await (await list('vic')).json();
    expect(first.items).toHaveLength(50);
    const second = await (await list('vic', `?before=${encodeURIComponent(first.next_before)}`)).json();
    const seen = [...first.items, ...second.items].map((r: { id: string }) => r.id);
    expect(new Set(seen).size).toBe(seen.length);
    const times = first.items.map((r: { requested_at: string }) => r.requested_at);
    expect(times).toEqual([...times].sort().reverse());
  });

  it('the responder state: on, off, or offline after 15 s without a heartbeat', async () => {
    const beat = (age: string, execute: boolean) =>
      responder.query(
        `INSERT INTO responder_heartbeat (id, last_seen_at, execute_enabled, version) VALUES (true, now() - $1::interval, $2, 't')
         ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at, execute_enabled = excluded.execute_enabled`,
        [age, execute],
      );
    await beat('1 second', true);
    expect((await lib.responderState()).state).toBe('on');
    await beat('1 second', false);
    expect((await lib.responderState()).state).toBe('off');
    await beat('16 seconds', true);
    expect((await lib.responderState()).state).toBe('offline');
  });
});

describe('a refusal from the database', () => {
  it('is logged loudly and becomes 403 or 409, never SQL', async () => {
    // Straight into the library with a viewer, as a route bug would.
    const refused = await lib.createRequest(ids.vic!, { kind: 'alert', incidentId: incident.id, namespace: 'payments', pod: 'p', podUid: 'u', reason: REASON }).catch((e) => e);
    expect(refused).toMatchObject({ status: 403, message: 'You may not do that' });
    expect(logs.join('\n')).toContain('THE DATABASE REFUSED');
    expect(logs.join('\n')).not.toContain(REASON);
  });
});
