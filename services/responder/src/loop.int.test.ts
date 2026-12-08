// The loop against real Postgres (as ks_responder): the alert action end to end, claims,
// expiry and resuming.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asActor, responseFixture, type ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { closeLeftovers, LIMITS, testResponder } from './testloop.js';
import { ResponderDb } from './db.js';

let f: ResponseFixture;
let analyst: string;
let adminUser: string;

beforeAll(async () => {
  f = responseFixture();
  analyst = await f.user('analyst', 'analyst');
  adminUser = await f.user('admin', 'admin');
});
beforeEach(async () => {
  await closeLeftovers(f);
});
afterAll(async () => {
  await f.cleanup();
});

const alertRequest = () => f.insert({ by: analyst, kind: 'alert' });

describe('alert, end to end', () => {
  it('planning -> awaiting approval -> approved -> done, with no cluster at all, even with execution off', async () => {
    const r = testResponder(f, { cluster: null, execute: false });
    const id = await alertRequest();
    await r.loop.tick();
    let row = await f.row(id);
    expect(row.status).toBe('awaiting_approval');
    expect(row.plan.steps[0]).toBe(`Mark incident ${row.incident_id} as acknowledged. No change to the cluster.`);
    expect(row.dry_run).toMatchObject({ passed: true, skipped: true, reason: 'no cluster call' });

    await f.approve(id, adminUser);
    await r.loop.tick();
    row = await f.row(id);
    expect(row.status).toBe('done');
    expect(row.result).toMatchObject({ acknowledged: true, calls: [] });
    expect(row.inverse).toBeNull();
    const warn = r.lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'response.alert');
    expect(warn).toMatchObject({ level: 40, incident_id: row.incident_id, requested_by: analyst, approved_by: adminUser });
    expect((await f.trail(id)).map((a) => [a.event, a.actor_kind])).toEqual([
      ['requested', 'user'],
      ['planned', 'responder'],
      ['approved', 'user'],
      ['executing', 'responder'],
      ['done', 'responder'],
    ]);
  });

  it('fails if the approver is no longer an active admin when it is carried out', async () => {
    const r = testResponder(f);
    const temp = await f.user('temp-admin', 'admin');
    const id = await alertRequest();
    await r.loop.tick();
    await f.approve(id, temp);
    await f.admin.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [temp]);
    await r.loop.tick();
    expect((await f.row(id)).result).toMatchObject({ code: 'approver_not_valid' });
    expect((await f.row(id)).status).toBe('failed');
  });
});

describe('claims', () => {
  it('two responders working at once never take the same row', async () => {
    const ids = [];
    for (let i = 0; i < 30; i++) ids.push(await alertRequest());
    const a = new ResponderDb(f.responder, LIMITS);
    const b = new ResponderDb(f.responder, LIMITS);
    const drain = async (db: ResponderDb) => {
      const taken: string[] = [];
      for (;;) {
        const row = await db.claimPlanning(['alert'], []);
        if (!row) return taken;
        taken.push(row.id);
      }
    };
    const [one, two] = await Promise.all([drain(a), drain(b)]);
    expect([...one, ...two].sort()).toEqual([...ids].sort());
    expect(new Set([...one, ...two]).size).toBe(30);
  });

  it('two whole responders plan and execute each request exactly once', async () => {
    const x = testResponder(f);
    const y = testResponder(f);
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await alertRequest());
    await Promise.all([x.loop.tick(), y.loop.tick()]);
    for (const id of ids) await f.approve(id, adminUser);
    await Promise.all([x.loop.tick(), y.loop.tick()]);
    for (const id of ids) {
      expect((await f.row(id)).status).toBe('done');
      expect((await f.trail(id)).map((a) => a.event)).toEqual(['requested', 'planned', 'approved', 'executing', 'done']);
    }
    const alerts = [...x.lines, ...y.lines].filter((l) => l.includes('"response.alert"'));
    expect(alerts).toHaveLength(12);
  });

  it('a claim that was taken over can no longer write', async () => {
    const db = new ResponderDb(f.responder, { ...LIMITS, staleSeconds: 0 });
    const id = await alertRequest();
    const first = (await db.claimPlanning(['alert'], []))!;
    const second = (await db.claimPlanning(['alert'], []))!;
    expect(second.id).toBe(id);
    expect(await db.planned(first, { plan: {}, dryRun: { passed: true } })).toBe(false);
    expect(await db.renew(first)).toBe(false);
    expect(await db.planned(second, { plan: {}, dryRun: { passed: true } })).toBe(true);
  });
});

describe('expiry', () => {
  it('by the database clock: unapproved after the TTL, approved after the max age', async () => {
    const waiting = await alertRequest();
    const planning = await alertRequest();
    const approved = await alertRequest();
    await f.advance(waiting, 'awaiting_approval', { requester: analyst, approver: adminUser });
    await f.advance(approved, 'approved', { requester: analyst, approver: adminUser });
    const db = new ResponderDb(f.responder, LIMITS);
    expect(await db.expire()).toEqual([]);
    const short = new ResponderDb(f.responder, { ...LIMITS, requestTtlSeconds: 0 });
    expect((await short.expire()).sort()).toEqual([waiting, planning].sort());
    expect((await f.row(approved)).status).toBe('approved');
    const aged = new ResponderDb(f.responder, { ...LIMITS, approvedMaxAgeSeconds: 0 });
    expect(await aged.expire()).toEqual([approved]);
    expect((await f.trail(approved)).at(-1)).toMatchObject({ event: 'expired', actor_kind: 'responder' });
  });

  it('an approval that was not started in time is never executed', async () => {
    const id = await alertRequest();
    await f.advance(id, 'approved', { requester: analyst, approver: adminUser });
    const r = testResponder(f, { limits: { approvedMaxAgeSeconds: 0 } });
    await r.loop.tick();
    expect((await f.row(id)).status).toBe('expired');
  });
});

describe('resuming', () => {
  it('a row left in executing is picked up once it is stale, not before', async () => {
    const id = await alertRequest();
    await f.advance(id, 'executing', { requester: analyst, approver: adminUser });
    const patient = testResponder(f);
    await patient.loop.tick();
    expect((await f.row(id)).status).toBe('executing');
    const eager = testResponder(f, { limits: { staleSeconds: 0 } });
    await eager.loop.tick();
    expect((await f.row(id)).result).toMatchObject({ acknowledged: true, resumed: true });
    expect((await f.row(id)).status).toBe('done');
  });

  it('a cancel that arrives while planning wins: the plan is not stored', async () => {
    const id = await alertRequest();
    const db = new ResponderDb(f.responder, LIMITS);
    const row = (await db.claimPlanning(['alert'], []))!;
    await asActor(f.web, analyst, (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]));
    expect(await db.planned(row, { plan: {}, dryRun: { passed: true } })).toBe(false);
    expect((await f.row(id)).status).toBe('cancelled');
  });
});

describe('heartbeat', () => {
  it('records the time, the safety switch and the version', async () => {
    await new ResponderDb(f.responder, LIMITS).heartbeat(false, '0.1.0');
    const { rows } = await f.web.query('SELECT execute_enabled, version, now() - last_seen_at < interval \'5 seconds\' AS fresh FROM responder_heartbeat');
    expect(rows).toEqual([{ execute_enabled: false, version: '0.1.0', fresh: true }]);
  });
});
