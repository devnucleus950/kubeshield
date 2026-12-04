// inspect incidents / incident / tree against Postgres (kubeshield_test): a real
// incident written by the correlator from the kill-chain fixture, plus hand-made
// rows for the id-prefix rules, a merged incident and a skipped_error outcome.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminUrl, correlatorPool, insertFixture, loadFixtureFile, makeLoop } from '@kubeshield/correlator/testdb';
import { findIncident, incident, incidents, tree } from './commands/incidents.js';

let admin: pg.Pool;
let realId: string;
const POD = `inspect-test-${randomUUID()}`;
const AMBIGUOUS = ['abcdef01-0000-4000-8000-000000000001', 'abcdef02-0000-4000-8000-000000000002'];
const MERGED = 'abcdee00-0000-4000-8000-000000000003';
let errorDetection: string;

async function capture(fn: () => Promise<unknown>): Promise<{ out: string; err: string; result: unknown }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
  try {
    const result = await fn();
    return { out: out.join('\n'), err: err.join('\n'), result };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

async function handMade(id: string, mergedInto: string | null): Promise<void> {
  await admin.query(
    `INSERT INTO incidents (id, pod_uid, status, first_event_time, last_event_time, first_detection_id, detection_count,
                            stages, peak_score, risk_score, risk_band, title, summary, explanation, logic_version, merged_into)
     VALUES ($1, $2, 'closed', '2030-01-01T00:00:00Z', '2030-01-01T00:01:00Z', $3, 0, '{}', 50, 50, 'high', 'hand-made', 's',
             '{"timeline":[],"why_it_matters":[],"what_to_check":[],"limits":[]}', 'test', $4)`,
    [id, POD, randomUUID(), mergedInto],
  );
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: adminUrl(), max: 2 });
  const f = loadFixtureFile('kill-chain');
  const ins = await insertFixture(admin, f);
  const pool = correlatorPool();
  try {
    await makeLoop(pool, () => Date.parse(f.start) + 60_000).runPass();
  } finally {
    await pool.end();
  }
  const pod = [...ins.podUids.values()][0]!;
  realId = (await admin.query('SELECT id FROM incidents WHERE pod_uid = $1', [pod])).rows[0].id;
  for (const id of AMBIGUOUS) await handMade(id, null);
  await handMade(MERGED, AMBIGUOUS[0]!);
  errorDetection = [...ins.detectionIds.values()][0]!;
  await admin.query(`UPDATE detection_outcomes SET outcome = 'skipped_error', incident_id = NULL, note = 'error P0001' WHERE detection_id = $1`, [errorDetection]);
});

afterAll(async () => {
  await admin.query('DELETE FROM incidents WHERE pod_uid = $1', [POD]);
  await admin.query(`DELETE FROM detection_outcomes WHERE detection_id = $1`, [errorDetection]);
  await admin.end();
});

describe('inspect incident id prefixes', () => {
  it('needs at least 6 characters', async () => {
    const r = await capture(() => findIncident(admin, 'abcde'));
    expect(r.result).toBeNull();
    expect(r.err).toContain('at least 6 characters');
  });

  it('rejects characters that cannot be in an id (no SQL wildcards get through)', async () => {
    for (const bad of ['abcdef%', 'abcdef_1', "abcdef'--"]) expect((await capture(() => findIncident(admin, bad))).result).toBeNull();
  });

  it('an ambiguous prefix lists every match and fails', async () => {
    const r = await capture(() => findIncident(admin, 'abcdef0'));
    expect(r.result).toBeNull();
    expect(r.err).toContain('2 incidents start with abcdef0');
    for (const id of AMBIGUOUS) expect(r.err).toContain(id);
  });

  it('an unknown prefix fails; a unique one (any case) finds the incident', async () => {
    expect((await capture(() => findIncident(admin, 'fedcba9876'))).err).toContain('no incident id starts with fedcba9876');
    expect((await capture(() => findIncident(admin, 'ABCDEF01'))).result).toBe(AMBIGUOUS[0]);
  });
});

describe('inspect incident / tree / incidents', () => {
  it('incident: title, risk lines that add up to the stored score, timeline and the tree', async () => {
    const r = await capture(() => incident(admin, realId.slice(0, 8), false));
    expect(r.result).toBe(true);
    expect(r.out).toContain(`Incident ${realId}`);
    expect(r.out).toContain('possible credential theft with outbound command-and-control traffic');
    expect(r.out).toMatch(/^Risk 100 \(critical\)$/m);
    expect(r.out).toMatch(/^ {2}base\s+80 {2}Highest detection: KS-RT-004 scored 80$/m);
    expect(r.out).toMatch(/^ {2}clamp\s+-20 {2}Capped at 100 \(raw total 120\)$/m);
    expect(r.out).toMatch(/^ {2}=\s+100$/m);
    expect(r.out).not.toContain('MISMATCH');
    expect(r.out).toContain('KS-RT-004');
    expect(r.out).toContain('[sh] pid 1 (inferred)');
    expect(r.out).toMatch(/bash {2}pid 214 {2}\S KS-RT-001 \(execution\)/);
  });

  it('tree: just the tree', async () => {
    const r = await capture(() => tree(admin, realId, false));
    expect(r.out.split('\n').filter((l) => l.includes(' pid '))).toHaveLength(7);
    expect(r.out).not.toContain('Risk');
  });

  it('a merged incident points to the incident it merged into', async () => {
    const r = await capture(() => incident(admin, MERGED.slice(0, 8), false));
    expect(r.out).toContain(`MERGED into ${AMBIGUOUS[0]}`);
    expect((await capture(() => tree(admin, MERGED, false))).out).toContain(`merged into ${AMBIGUOUS[0]}`);
  });

  it('incidents: lists non-merged incidents with the filters, and counts the merged ones', async () => {
    const r = await capture(() => incidents(admin, { open: false, minScore: 100, limit: 1000, errors: false, json: false }));
    expect(r.out).toContain(realId.slice(0, 8));
    expect(r.out).not.toContain('abcdef01'); // score 50
    expect(r.out).not.toContain('abcdee00'); // merged
    expect(r.out).toMatch(/merged incident\(s\) not listed/);
    const open = await capture(() => incidents(admin, { open: true, limit: 1000, errors: false, json: false }));
    expect(open.out).not.toContain('abcdef01'); // closed
  });

  it('incidents --errors: detections recorded skipped_error, with their note', async () => {
    const r = await capture(() => incidents(admin, { open: false, limit: 1000, errors: true, json: false }));
    expect(r.out).toContain(errorDetection);
    expect(r.out).toContain('error P0001');
  });
});
