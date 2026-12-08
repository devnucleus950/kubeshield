// Migration 011, against real Postgres as the real roles. The database is the last line:
// every allowed status move works, every other move is refused, nobody approves their own
// request, and neither app role can write, change or delete history.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asActor, EXPIRE_NOW, responseFixture, type ResponseFixture } from './responses-testdb.js';

const STATUSES = ['planning', 'awaiting_approval', 'approved', 'executing', 'invalid', 'rejected', 'cancelled', 'expired', 'done', 'failed', 'simulated'] as const;
type Actor = 'requester' | 'otherAdmin' | 'analyst' | 'viewer' | 'disabledAdmin' | 'responder';

// The table of section 8: from -> to -> who.
const ALLOWED: Record<string, Actor> = {
  'planning>awaiting_approval': 'responder',
  'planning>invalid': 'responder',
  'planning>cancelled': 'requester',
  'awaiting_approval>cancelled': 'requester',
  'awaiting_approval>approved': 'otherAdmin',
  'awaiting_approval>rejected': 'otherAdmin',
  'planning>expired': 'responder',
  'awaiting_approval>expired': 'responder',
  'approved>expired': 'responder',
  'approved>executing': 'responder',
  'executing>done': 'responder',
  'executing>failed': 'responder',
  'executing>simulated': 'responder',
};

let f: ResponseFixture;
let ids: Record<Exclude<Actor, 'responder'>, string>;

beforeAll(async () => {
  f = responseFixture();
  ids = {
    requester: await f.user('requester', 'admin'), // an admin, so four-eyes is really tested
    otherAdmin: await f.user('other', 'admin'),
    analyst: await f.user('analyst', 'analyst'),
    viewer: await f.user('viewer', 'viewer'),
    disabledAdmin: await f.user('disabled', 'admin', 'disabled'),
  };
});
afterAll(async () => {
  await f.cleanup();
});

const who = () => ({ requester: ids.requester, approver: ids.otherAdmin });
async function inStatus(status: string, kind: 'alert' | 'isolate' = 'isolate'): Promise<string> {
  const id = await f.insert({ by: ids.requester, kind });
  await f.advance(id, status, who());
  return id;
}

/** Tries a move as `actor`, filling in every column that role is granted and the target needs. */
function attempt(id: string, to: string, actor: Actor): Promise<unknown> {
  if (actor === 'responder') {
    const extra: Record<string, string> = {
      awaiting_approval: `, plan = '{}', dry_run = '{"passed":true}'`,
      invalid: `, plan_error = '{"code":"x","message":"y"}'`,
      executing: `, claimed_at = now()`,
      done: `, finished_at = now(), result = '{}'`,
      failed: `, finished_at = now(), result = '{}'`,
      simulated: `, finished_at = now(), result = '{}'`,
    };
    return asActor(f.responder, 'responder', (c) => c.query(`UPDATE response_requests SET status = $2${extra[to] ?? ''} WHERE id = $1`, [id, to]), {
      ...EXPIRE_NOW,
      // approved -> executing needs a real (not zero) approval age
      ...(to === 'executing' ? { approved_max_age_seconds: '300' } : {}),
    });
  }
  const decides = to === 'approved' || to === 'rejected';
  return asActor(f.web, ids[actor], (c) =>
    decides
      ? c.query(`UPDATE response_requests SET status = $2, decided_by = $3, decision_note = 'note' WHERE id = $1`, [id, to, ids[actor]])
      : c.query(`UPDATE response_requests SET status = $2 WHERE id = $1`, [id, to]),
  );
}

describe('the state machine: every move, by every actor', () => {
  const actors: Actor[] = ['requester', 'otherAdmin', 'analyst', 'viewer', 'disabledAdmin', 'responder'];
  for (const from of STATUSES) {
    it(`from ${from}`, async () => {
      let id = await inStatus(from);
      for (const to of STATUSES) {
        if (to === from) continue;
        for (const actor of actors) {
          const allowed = ALLOWED[`${from}>${to}`] === actor;
          const label = `${from} -> ${to} as ${actor}`;
          if (!allowed) {
            await expect(attempt(id, to, actor), label).rejects.toMatchObject({ code: expect.stringMatching(/^(KS00[123]|42501|23514)$/) });
            continue;
          }
          const before = (await f.trail(id)).length;
          await attempt(id, to, actor);
          expect((await f.row(id)).status, label).toBe(to);
          const trail = await f.trail(id);
          expect(trail.length, label).toBe(before + 1);
          expect(trail.at(-1), label).toMatchObject({ from_status: from, to_status: to, actor_kind: actor === 'responder' ? 'responder' : 'user', actor_id: actor === 'responder' ? null : ids[actor] });
          id = await inStatus(from); // a fresh row for the next attempts
        }
      }
      expect((await f.row(id)).status).toBe(from); // no refused attempt changed it
    }, 60_000);
  }
});

describe('conditions on a move', () => {
  const asResponder = (sql: string, id: string, settings = {}) => asActor(f.responder, 'responder', (c) => c.query(sql, [id]), settings);

  it('planning -> awaiting_approval needs a plan and a PASSED dry run', async () => {
    const id = await inStatus('planning');
    for (const set of [`dry_run = '{"passed":true}'`, `plan = '{}'`, `plan = '{}', dry_run = '{"passed":false}'`, `plan = '{}', dry_run = '{"passed":"true"}'`]) {
      await expect(asResponder(`UPDATE response_requests SET status = 'awaiting_approval', ${set} WHERE id = $1`, id), set).rejects.toMatchObject({ code: 'KS003' });
    }
  });

  it('invalid needs plan_error; a rejection needs a note; finishing needs a result', async () => {
    await expect(asResponder(`UPDATE response_requests SET status = 'invalid' WHERE id = $1`, await inStatus('planning'))).rejects.toMatchObject({ code: 'KS003' });
    const waiting = await inStatus('awaiting_approval');
    for (const note of [null, '', '   ']) {
      await expect(
        asActor(f.web, ids.otherAdmin, (c) => c.query(`UPDATE response_requests SET status = 'rejected', decided_by = $2, decision_note = $3 WHERE id = $1`, [waiting, ids.otherAdmin, note])),
      ).rejects.toMatchObject({ code: 'KS003' });
    }
    const running = await inStatus('executing');
    await expect(asResponder(`UPDATE response_requests SET status = 'done', finished_at = now() WHERE id = $1`, running)).rejects.toMatchObject({ code: 'KS003' });
  });

  it('expiry only when old enough, by the limit passed in the transaction; no limit, no expiry', async () => {
    const waiting = await inStatus('awaiting_approval');
    const expire = (settings: Record<string, string>) => asResponder(`UPDATE response_requests SET status = 'expired' WHERE id = $1`, waiting, settings);
    await expect(expire({})).rejects.toMatchObject({ code: 'KS003' });
    await expect(expire({ request_ttl_seconds: '3600' })).rejects.toMatchObject({ code: 'KS003' });
    const approved = await inStatus('approved');
    await expect(asResponder(`UPDATE response_requests SET status = 'expired' WHERE id = $1`, approved, { approved_max_age_seconds: '300', request_ttl_seconds: '0' })).rejects.toMatchObject({ code: 'KS003' });
    await expire({ request_ttl_seconds: '0' });
  });

  it('an approval older than the limit cannot start executing; neither can one with no limit given', async () => {
    const id = await inStatus('approved');
    const start = (settings: Record<string, string>) => asResponder(`UPDATE response_requests SET status = 'executing', claimed_at = now() WHERE id = $1`, id, settings);
    await expect(start({ approved_max_age_seconds: '0' })).rejects.toMatchObject({ code: 'KS003' });
    await expect(start({})).rejects.toMatchObject({ code: 'KS003' });
    await expect(asResponder(`UPDATE response_requests SET status = 'executing' WHERE id = $1`, id, { approved_max_age_seconds: '300' })).rejects.toMatchObject({ code: 'KS003' });
    await start({ approved_max_age_seconds: '300' });
  });

  it('the database stamps requested_at and decided_at itself', async () => {
    const id = await inStatus('awaiting_approval');
    await asActor(f.web, ids.otherAdmin, (c) => c.query(`UPDATE response_requests SET status = 'approved', decided_by = $2, decided_at = '2099-01-01' WHERE id = $1`, [id, ids.otherAdmin]));
    const row = await f.row(id);
    expect(Math.abs(row.decided_at.getTime() - Date.now())).toBeLessThan(60_000);
    expect(Math.abs(row.requested_at.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('the plan, dry run and target UID are fixed once planning ends', async () => {
    const id = await inStatus('approved');
    for (const set of [`plan = '{"x":1}'`, `dry_run = '{"passed":true,"x":1}'`, `target_uid = 'other'`]) {
      await expect(asResponder(`UPDATE response_requests SET status = 'executing', claimed_at = now(), ${set} WHERE id = $1`, id, { approved_max_age_seconds: '300' }), set).rejects.toMatchObject({ code: 'KS003' });
    }
    // The UID taken from the incident cannot be swapped during planning either.
    await expect(asResponder(`UPDATE response_requests SET status = 'awaiting_approval', plan = '{}', dry_run = '{"passed":true}', target_uid = 'other' WHERE id = $1`, await inStatus('planning'))).rejects.toMatchObject({ code: 'KS003' });
  });

  it('without a status change: only the responder renewing claimed_at while planning or executing', async () => {
    for (const status of ['planning', 'executing']) {
      const id = await inStatus(status);
      await asResponder('UPDATE response_requests SET claimed_at = now() WHERE id = $1', id);
      await expect(asResponder(`UPDATE response_requests SET claimed_at = now(), result = '{}' WHERE id = $1`, id)).rejects.toMatchObject({ code: 'KS001' });
    }
    for (const status of ['awaiting_approval', 'approved', 'done']) {
      await expect(asResponder('UPDATE response_requests SET claimed_at = now() WHERE id = $1', await inStatus(status)), status).rejects.toMatchObject({ code: 'KS001' });
    }
    const waiting = await inStatus('awaiting_approval');
    await expect(asActor(f.web, ids.otherAdmin, (c) => c.query(`UPDATE response_requests SET decision_note = 'x' WHERE id = $1`, [waiting]))).rejects.toMatchObject({ code: 'KS001' });
  });
});

describe('four eyes (rule 1)', () => {
  it('raw SQL as ks_web cannot approve or reject its own row, whatever decided_by says', async () => {
    const id = await inStatus('awaiting_approval');
    for (const [actor, decidedBy] of [
      [ids.requester, ids.requester],
      [ids.requester, ids.otherAdmin],
      [ids.otherAdmin, ids.requester],
    ] as const) {
      await expect(
        asActor(f.web, actor, (c) => c.query(`UPDATE response_requests SET status = 'approved', decided_by = $2 WHERE id = $1`, [id, decidedBy])),
      ).rejects.toMatchObject({ code: 'KS002' });
    }
    expect((await f.row(id)).status).toBe('awaiting_approval');
  });

  it('the CHECK constraint holds even with the triggers switched off', async () => {
    const id = await inStatus('awaiting_approval');
    const c = await f.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`); // superuser only: disables triggers
      await expect(c.query('UPDATE response_requests SET decided_by = requested_by WHERE id = $1', [id])).rejects.toMatchObject({ constraint: 'response_requests_four_eyes' });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('who may create a request', () => {
  it('an active analyst or admin, for themselves, starting in planning', async () => {
    await expect(f.insert({ by: ids.analyst })).resolves.toBeDefined();
    await expect(f.insert({ by: ids.viewer })).rejects.toMatchObject({ code: 'KS002' });
    await expect(f.insert({ by: ids.disabledAdmin })).rejects.toMatchObject({ code: 'KS002' });
    await expect(f.insert({ by: ids.analyst }, ids.otherAdmin)).rejects.toMatchObject({ code: 'KS002' });
    await expect(f.insert({ by: ids.analyst, status: 'approved' })).rejects.toMatchObject({ code: 'KS001' });
  });

  it('with no actor setting, nothing can be created or changed', async () => {
    await expect(f.insert({ by: ids.analyst }, null)).rejects.toMatchObject({ code: 'KS002' });
    const id = await inStatus('planning');
    for (const actor of [null, '']) {
      await expect(asActor(f.web, actor, (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: 'KS002' });
      await expect(asActor(f.responder, actor, (c) => c.query(`UPDATE response_requests SET status = 'invalid', plan_error = '{}' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: 'KS002' });
    }
    // A responder may not pose as a person, nor the web app as the responder.
    await expect(asActor(f.responder, ids.otherAdmin, (c) => c.query(`UPDATE response_requests SET status = 'invalid', plan_error = '{}' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: 'KS002' });
    await expect(asActor(f.web, 'responder', (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: 'KS002' });
    expect((await f.trail(id)).length).toBe(1);
  });

  it('even a superuser cannot move a request', async () => {
    const id = await inStatus('planning');
    await expect(asActor(f.admin, ids.requester, (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]))).rejects.toMatchObject({ code: 'KS002' });
  });

  it('reason length and Kubernetes names are checked', async () => {
    await expect(f.insert({ by: ids.analyst, reason: 'too short' })).rejects.toMatchObject({ code: '23514' });
    await expect(f.insert({ by: ids.analyst, reason: '          x' })).rejects.toMatchObject({ code: '23514' });
    await expect(f.insert({ by: ids.analyst, reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: '23514' });
    await expect(f.insert({ by: ids.analyst, reason: 'x'.repeat(500) })).resolves.toBeDefined();
    await expect(f.insert({ by: ids.analyst, pod: 'a/../b' })).rejects.toMatchObject({ code: '23514' });
    await expect(f.insert({ by: ids.analyst, namespace: 'Bad NS' })).rejects.toMatchObject({ code: '23514' });
  });

  it('an undo only for a finished isolation, with the same target', async () => {
    const pod = `undo-${randomUUID().slice(0, 8)}`;
    const incidentId = randomUUID();
    const uid = randomUUID();
    const original = await f.insert({ by: ids.requester, pod, incidentId, uid });
    const undo = (o: Partial<Parameters<ResponseFixture['insert']>[0]> = {}) => f.insert({ by: ids.analyst, kind: 'undo', undoOf: original, pod, incidentId, uid, ...o });
    await expect(undo()).rejects.toMatchObject({ code: 'KS001' }); // not done yet
    await f.advance(original, 'done', who());
    await expect(undo({ pod: 'another-pod' })).rejects.toMatchObject({ code: 'KS003' });
    await expect(undo({ uid: randomUUID() })).rejects.toMatchObject({ code: 'KS003' });
    await expect(undo({ undoOf: await inStatus('done', 'alert') })).rejects.toMatchObject({ code: 'KS001' });
    await expect(undo({ undoOf: null })).rejects.toMatchObject({ code: 'KS001' });
    await expect(f.insert({ by: ids.analyst, kind: 'isolate', undoOf: original, pod: `x-${pod}` })).rejects.toMatchObject({ constraint: 'response_requests_undo_of' });
    const first = await undo();
    await expect(undo()).rejects.toMatchObject({ constraint: 'response_requests_one_live_undo' });
    await f.advance(first, 'simulated', who());
    const second = await undo(); // a simulated undo changed nothing: ask again
    await f.advance(second, 'done', who());
    await expect(undo()).rejects.toMatchObject({ constraint: 'response_requests_one_live_undo' });
  });

  it('at most one open isolation per pod', async () => {
    const pod = `one-${randomUUID().slice(0, 8)}`;
    const first = await f.insert({ by: ids.analyst, pod });
    await expect(f.insert({ by: ids.requester, pod })).rejects.toMatchObject({ constraint: 'response_requests_one_open_isolate' });
    await expect(f.insert({ by: ids.requester, pod, kind: 'alert' })).resolves.toBeDefined();
    await expect(f.insert({ by: ids.requester, pod, namespace: 'batch' })).resolves.toBeDefined();
    await f.advance(first, 'invalid', who());
    await expect(f.insert({ by: ids.requester, pod })).resolves.toBeDefined();
  });
});

describe('grants (rule 10)', () => {
  const denied = { code: '42501' };

  it('ks_web changes only status and the decision columns', async () => {
    const id = await inStatus('planning');
    for (const set of [`plan = '{}'`, `dry_run = '{}'`, `result = '{}'`, `inverse = '{}'`, `target_pod = 'x'`, `target_uid = 'x'`, `reason = 'another reason here'`, `requested_by = requested_by`, `claimed_at = now()`, `finished_at = now()`]) {
      await expect(asActor(f.web, ids.otherAdmin, (c) => c.query(`UPDATE response_requests SET ${set} WHERE id = $1`, [id])), set).rejects.toMatchObject(denied);
    }
  });

  it('ks_responder cannot create requests or write decisions or what was asked', async () => {
    const id = await inStatus('planning');
    for (const set of [`decided_by = requested_by`, `decision_note = 'x'`, `reason = 'another reason here'`, `target_pod = 'x'`, `target_namespace = 'x'`, `requested_by = requested_by`, `kind = 'alert'`]) {
      await expect(asActor(f.responder, 'responder', (c) => c.query(`UPDATE response_requests SET ${set} WHERE id = $1`, [id])), set).rejects.toMatchObject(denied);
    }
    await expect(asActor(f.responder, 'responder', (c) => c.query(`INSERT INTO response_requests (kind) VALUES ('alert')`))).rejects.toMatchObject(denied);
  });

  it('neither role can change or delete the audit, or delete requests (drill 12)', async () => {
    const id = await inStatus('done');
    for (const [name, pool] of [['ks_web', f.web], ['ks_responder', f.responder]] as const) {
      for (const sql of [
        `UPDATE response_audit SET event = 'approved'`,
        `UPDATE response_audit SET actor_id = NULL`,
        `DELETE FROM response_audit`,
        `TRUNCATE response_audit`,
        `DELETE FROM response_requests`,
        `TRUNCATE response_requests`,
      ]) {
        await expect(pool.query(sql), `${name}: ${sql}`).rejects.toMatchObject(denied);
      }
    }
    expect((await f.trail(id)).map((a) => a.event)).toEqual(['requested', 'planned', 'approved', 'executing', 'done']);
  });

  it('ks_web cannot insert audit rows at all', async () => {
    const id = await inStatus('planning');
    await expect(
      asActor(f.web, ids.otherAdmin, (c) => c.query(`INSERT INTO response_audit (request_id, actor_kind, actor_id, event) VALUES ($1, 'user', $2, 'approved')`, [id, ids.otherAdmin])),
    ).rejects.toMatchObject(denied);
  });

  it('ks_responder may insert only k8s_call rows, and only for work in hand (a database trigger)', async () => {
    const insert = (id: string, actorKind: string, event: string) =>
      asActor(f.responder, 'responder', (c) => c.query(`INSERT INTO response_audit (request_id, actor_kind, event, detail) VALUES ($1, $2, $3, '{}')`, [id, actorKind, event]));
    const planning = await inStatus('planning');
    await insert(planning, 'responder', 'k8s_call');
    await insert(await inStatus('executing'), 'responder', 'k8s_call');
    for (const event of ['requested', 'planned', 'approved', 'rejected', 'executing', 'done', 'failed', 'simulated']) {
      await expect(insert(planning, 'responder', event), event).rejects.toMatchObject({ code: 'KS002' });
    }
    await expect(insert(planning, 'user', 'k8s_call')).rejects.toMatchObject({ code: expect.stringMatching(/^(KS002|23514)$/) });
    // Never claimed by a responder: no call can belong to it.
    for (const status of ['awaiting_approval', 'approved', 'cancelled', 'rejected']) {
      await expect(insert(await inStatus(status), 'responder', 'k8s_call'), status).rejects.toMatchObject({ code: 'KS003' });
    }
    // Claimed and just finished: a call still in flight is recorded. Later it is refused.
    const finished = await inStatus('done');
    await insert(finished, 'responder', 'k8s_call');
    const c = await f.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE response_requests SET updated_at = now() - interval '3 minutes' WHERE id = $1`, [finished]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await expect(insert(finished, 'responder', 'k8s_call')).rejects.toMatchObject({ code: 'KS003' });
    // It cannot even name a user or a status move.
    await expect(f.responder.query(`INSERT INTO response_audit (request_id, actor_kind, event, actor_id) VALUES ($1, 'responder', 'k8s_call', $2)`, [planning, ids.otherAdmin])).rejects.toMatchObject(denied);
    await expect(f.responder.query(`INSERT INTO response_audit (request_id, actor_kind, event, to_status) VALUES ($1, 'responder', 'k8s_call', 'approved')`, [planning])).rejects.toMatchObject(denied);
  });

  it('ks_responder reads three user columns and nothing else of the rest', async () => {
    await expect(f.responder.query('SELECT id, role, status FROM users LIMIT 1')).resolves.toBeDefined();
    for (const sql of [
      'SELECT email FROM users',
      'SELECT password_hash FROM users',
      'SELECT * FROM sessions',
      'SELECT * FROM login_attempts',
      'SELECT * FROM user_audit',
      'SELECT * FROM events',
      'SELECT * FROM detections',
      'SELECT * FROM incidents',
      'SELECT * FROM workloads',
      `UPDATE users SET role = 'admin'`,
      'CREATE TABLE ks_responder_was_here (x int)',
    ]) {
      await expect(f.responder.query(sql), sql).rejects.toMatchObject(denied);
    }
  });

  it('the heartbeat: written by the responder, read-only for the web app', async () => {
    await f.responder.query(
      `INSERT INTO responder_heartbeat (id, last_seen_at, execute_enabled, version) VALUES (true, now(), false, 'test')
       ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), execute_enabled = false, version = 'test'`,
    );
    await expect(f.web.query('SELECT * FROM responder_heartbeat')).resolves.toMatchObject({ rowCount: 1 });
    await expect(f.web.query('UPDATE responder_heartbeat SET execute_enabled = true')).rejects.toMatchObject(denied);
  });
});
