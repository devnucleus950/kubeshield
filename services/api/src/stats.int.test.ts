// GET /v1/stats against known incidents in kubeshield_test, connected as ks_api.
// Other test files leave incidents behind in the shared test database, so every field
// is checked as the CHANGE caused by the fixture below (files run one at a time).
//
// Fixture (namespace unique to this run):
//   A open   critical 100  pod 1  9 detections
//   B closed critical  98  pod 1  6 detections
//   C closed high      63  pod 2  3 detections
//   D closed medium    30  pod 3  2 detections
//   M closed critical  90  pod 4  7 detections, MERGED into A: left out of every count
// Expected change: open +1, critical +2, pods +3, detections +20, total +4.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUrl, apiUrl } from '@kubeshield/correlator/testdb';
import { createApp } from './app.js';
import { poolOptions } from './config.js';

const KEY = 'b2'.repeat(32);
const NS = `stats-${randomUUID().slice(0, 8)}`;
let admin: pg.Pool;
let pool: pg.Pool;
let app: ReturnType<typeof createApp>;

type Stats = { open_incidents: number; critical_incidents: number; pods_involved: number; detections_grouped: number; incidents_total: number; as_of: string };

async function stats(): Promise<Stats> {
  const r = await request(app).get('/v1/stats').set('x-api-key', KEY);
  expect(r.status).toBe(200);
  return r.body as Stats;
}

async function insert(o: { status: string; score: number; band: string; pod: string; detections: number; mergedInto?: string }): Promise<string> {
  const id = randomUUID();
  const t = new Date(Date.UTC(2032, 0, 1)).toISOString();
  await admin.query(
    `INSERT INTO incidents (id, pod_uid, namespace, pod_name, status, first_event_time, last_event_time, first_detection_id,
                            detection_count, stages, peak_score, risk_score, risk_band, title, summary, explanation, logic_version, merged_into)
     VALUES ($1, $2, $3, 'p', $4, $5, $5, $6, $7, '{execution}', $8, $8, $9, 't', 's', '{}', 'test', $10)`,
    [id, `${NS}-${o.pod}`, NS, o.status, t, randomUUID(), o.detections, o.score, o.band, o.mergedInto ?? null],
  );
  return id;
}

let before: Stats;
let after: Stats;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: adminUrl(), max: 2 });
  pool = new pg.Pool(poolOptions(apiUrl()));
  app = createApp({ pool, maxLimit: 200, apiKey: KEY, logger: pino({ level: 'silent' }) });
  before = await stats();
  const a = await insert({ status: 'open', score: 100, band: 'critical', pod: 'pod1', detections: 9 });
  await insert({ status: 'closed', score: 98, band: 'critical', pod: 'pod1', detections: 6 });
  await insert({ status: 'closed', score: 63, band: 'high', pod: 'pod2', detections: 3 });
  await insert({ status: 'closed', score: 30, band: 'medium', pod: 'pod3', detections: 2 });
  await insert({ status: 'closed', score: 90, band: 'critical', pod: 'pod4', detections: 7, mergedInto: a });
  after = await stats();
});

afterAll(async () => {
  await admin.query('DELETE FROM incidents WHERE namespace = $1', [NS]);
  await pool.end();
  await admin.end();
});

describe('GET /v1/stats', () => {
  it('has exactly the documented fields', () => {
    expect(Object.keys(after).sort()).toEqual(['as_of', 'critical_incidents', 'detections_grouped', 'incidents_total', 'open_incidents', 'pods_involved']);
  });
  it('open_incidents counts open, unmerged incidents', () => expect(after.open_incidents - before.open_incidents).toBe(1));
  it('critical_incidents counts the critical band, open or closed, merged left out', () => expect(after.critical_incidents - before.critical_incidents).toBe(2));
  it('pods_involved counts distinct pods (a merged incident\'s own pod is left out)', () => expect(after.pods_involved - before.pods_involved).toBe(3));
  it('detections_grouped sums linked detections of unmerged incidents', () => expect(after.detections_grouped - before.detections_grouped).toBe(20));
  it('incidents_total counts unmerged incidents', () => expect(after.incidents_total - before.incidents_total).toBe(4));
  it('as_of is an ISO time from now', () => {
    expect(after.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(after.as_of) - Date.now())).toBeLessThan(60_000);
  });

  it('same rules as the other endpoints: key, GET only, no query parameters, no-store', async () => {
    expect((await request(app).get('/v1/stats')).status).toBe(401);
    expect((await request(app).get('/v1/stats').set('x-api-key', 'wrong')).status).toBe(401);
    const post = await request(app).post('/v1/stats').set('x-api-key', KEY);
    expect(post.status).toBe(405);
    const q = await request(app).get('/v1/stats?x=1').set('x-api-key', KEY);
    expect(q.status).toBe(400);
    expect(q.body.error.message).toBe('this endpoint takes no query parameters');
    const ok = await request(app).get('/v1/stats').set('x-api-key', KEY);
    expect(ok.headers['cache-control']).toBe('no-store');
  });

  it('list items carry previous_incident_id', async () => {
    const r = await request(app).get(`/v1/incidents?namespace=${NS}`).set('x-api-key', KEY);
    expect(r.body.items).toHaveLength(4);
    for (const i of r.body.items) expect(i).toHaveProperty('previous_incident_id', null);
  });
});
