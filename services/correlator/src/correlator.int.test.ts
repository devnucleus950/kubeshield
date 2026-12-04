// Integration tests: the real loop and store against kubeshield_test, connected
// as the ks_correlator role. Each test uses its own fresh pod uids.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdvisoryLock } from './lock.js';
import { adminUrl, correlatorPool, correlatorUrl, insertDetection, insertFixture, insertPosture, loadFixtureFile, makeLoop, TEST_CONFIG, type Inserted } from './testdb.js';

let admin: pg.Pool;
let pool: pg.Pool;
const podsCreated: string[] = [];

beforeAll(() => {
  admin = new pg.Pool({ connectionString: adminUrl() });
  pool = correlatorPool();
});
afterAll(async () => {
  // Evidence rows this file created (detections, links and outcomes cascade); then the incidents.
  await admin.query('DELETE FROM events WHERE pod_uid = ANY($1)', [podsCreated]);
  await admin.query('DELETE FROM incidents WHERE pod_uid = ANY($1)', [podsCreated]);
  await pool.end();
  await admin.end();
});

const track = (ins: Inserted) => {
  for (const p of ins.podUids.values()) podsCreated.push(p);
  return ins;
};
const incidentsOf = async (podUid: string) =>
  (await admin.query('SELECT * FROM incidents WHERE pod_uid = $1 ORDER BY first_event_time', [podUid])).rows;
const outcomesOf = async (ids: string[]) =>
  (await admin.query('SELECT detection_id, outcome, incident_id, note FROM detection_outcomes WHERE detection_id = ANY($1::uuid[])', [ids])).rows;
async function drain(loop: ReturnType<typeof makeLoop>, passes = 3) {
  for (let i = 0; i < passes; i++) await loop.runPass();
}

describe('correlator against Postgres (as ks_correlator)', () => {
  it('kill-chain: exactly one incident, all 9 detections linked, score and tree stored', async () => {
    const f = loadFixtureFile('kill-chain');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    await drain(makeLoop(pool, () => Date.parse(f.start) + 60_000));

    const incs = await incidentsOf(pod);
    expect(incs).toHaveLength(1);
    const inc = incs[0];
    expect(inc).toMatchObject({ status: 'open', detection_count: 9, risk_score: 100, risk_band: 'critical', merged_into: null, logic_version: 'p3.1+scoring.v1' });
    expect(inc.stages).toEqual(['execution', 'credential_access', 'discovery', 'command_and_control']);
    expect(inc.title).toContain('possible credential theft');

    const outcomes = await outcomesOf([...ins.detectionIds.values()]);
    expect(outcomes).toHaveLength(9);
    expect(new Set(outcomes.map((o) => `${o.outcome}:${o.incident_id}`))).toEqual(new Set([`linked:${inc.id}`]));

    const factors = (await admin.query('SELECT factor_key, points FROM incident_risk_factors WHERE incident_id = $1 ORDER BY position', [inc.id])).rows;
    expect(factors.map((r) => [r.factor_key, r.points])).toEqual([['base', 80], ['stage_spread', 24], ['progression', 10], ['repeat', 6], ['clamp', -20]]);
    expect(factors.reduce((s, r) => s + r.points, 0)).toBe(inc.risk_score);

    const nodes = (await admin.query('SELECT node_id, pid, parent_node_id, stub FROM incident_processes WHERE incident_id = $1 ORDER BY node_id', [inc.id])).rows;
    const byId = new Map(nodes.map((n) => [n.node_id, n]));
    const depth = (n: { parent_node_id: number | null }): number => (n.parent_node_id === null ? 1 : 1 + depth(byId.get(n.parent_node_id)!));
    expect(Math.max(...nodes.map(depth))).toBeGreaterThanOrEqual(3);
    expect(nodes.find((n) => n.pid === 1)).toMatchObject({ stub: true, parent_node_id: null });
  });

  it('two-pods: two incidents, each with only its own detections', async () => {
    const f = loadFixtureFile('two-pods');
    const ins = track(await insertFixture(admin, f));
    await drain(makeLoop(pool, () => Date.parse(f.start) + 60_000));
    for (const pod of ins.podUids.values()) {
      const incs = await incidentsOf(pod);
      expect(incs).toHaveLength(1);
      const linked = (await admin.query(
        `SELECT DISTINCT e.pod_uid FROM incident_detections l JOIN detections d USING (detection_id) JOIN events e USING (event_id) WHERE l.incident_id = $1`,
        [incs[0].id],
      )).rows;
      expect(linked).toEqual([{ pod_uid: pod }]);
    }
  });

  it('late-bridge: two incidents, then the late event merges them (older survives, newer merged_into)', async () => {
    const f = loadFixtureFile('late-bridge');
    const ins = track(await insertFixture(admin, f, { filter: (e) => e.part === 'bursts' }));
    const pod = [...ins.podUids.values()][0]!;
    const start = Date.parse(f.start);
    let now = start + 25 * 60_000;
    const loop = makeLoop(pool, () => now);
    await drain(loop);
    const before = await incidentsOf(pod);
    expect(before).toHaveLength(2);
    expect(before[1].previous_incident_id).toBe(before[0].id);
    expect(before.map((i) => i.risk_score)).toEqual([63, 88]);

    await insertFixture(admin, f, { filter: (e) => e.part === 'late', reuse: ins });
    now += 60_000;
    await drain(loop);
    const after = await incidentsOf(pod);
    const survivor = after.find((i) => i.id === before[0].id);
    const merged = after.find((i) => i.id === before[1].id);
    expect(survivor).toMatchObject({ merged_into: null, detection_count: 7, risk_score: 100 });
    expect(merged).toMatchObject({ merged_into: before[0].id, status: 'closed' });
    const links = (await admin.query('SELECT incident_id, count(*)::int AS n FROM incident_detections WHERE incident_id = ANY($1::uuid[]) GROUP BY incident_id', [[before[0].id, before[1].id]])).rows;
    expect(links).toEqual([{ incident_id: before[0].id, n: 7 }]);
    const mergedTree = await admin.query('SELECT count(*)::int AS n FROM incident_processes WHERE incident_id = $1', [before[1].id]);
    expect(mergedTree.rows[0].n).toBe(0);
  });

  it('only low detections: no incident, each skipped_low; a later anchor in the same gap links them', async () => {
    const f = loadFixtureFile('benign-noise');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    const start = Date.parse(f.start);
    const loop = makeLoop(pool, () => start + 600_000);
    await drain(loop);
    expect(await incidentsOf(pod)).toHaveLength(0);
    const outs = await outcomesOf([...ins.detectionIds.values()]);
    expect(outs).toHaveLength(10);
    expect(new Set(outs.map((o) => o.outcome))).toEqual(new Set(['skipped_low']));

    // A high detection inside the quiet period of the last low one: everything joins one incident.
    const ev = (await admin.query('SELECT event_id, occurred_at FROM events WHERE pod_uid = $1 ORDER BY occurred_at DESC LIMIT 1', [pod])).rows[0];
    const high = randomUUID();
    await insertDetection(admin, { id: high, eventId: ev.event_id, ruleId: 'KS-RT-001', category: 'shell_execution', stage: 'execution', score: 50 });
    await drain(loop);
    const incs = await incidentsOf(pod);
    expect(incs).toHaveLength(1);
    expect(incs[0].detection_count).toBe(11);
    const after = await outcomesOf([...ins.detectionIds.values(), high]);
    expect(new Set(after.map((o) => o.outcome))).toEqual(new Set(['linked']));
  });

  it('out-of-order commit: a detection committed after later ones were processed is still picked up', async () => {
    const f = loadFixtureFile('pid-reuse');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    const start = Date.parse(f.start);
    const loop = makeLoop(pool, () => start + 60_000);

    // A transaction holding a detection with the LOWEST possible id stays open...
    const held = await admin.connect();
    await held.query('BEGIN');
    const evRow = (await held.query('SELECT event_id FROM events WHERE pod_uid = $1 ORDER BY occurred_at LIMIT 1', [pod])).rows[0];
    const lowId = '00000000-0000-4000-8000-000000000001';
    await held.query('DELETE FROM detections WHERE detection_id = $1', [lowId]); // leftover from an interrupted run
    await insertDetection(held, { id: lowId, eventId: evRow.event_id, ruleId: 'KS-RT-012', category: 'suspicious_network', stage: 'discovery', score: 50 });
    // ...while the correlator processes everything visible (higher ids, later created_at).
    await drain(loop);
    expect((await incidentsOf(pod))[0].detection_count).toBe(3);
    await held.query('COMMIT');
    held.release();
    try {
      await drain(loop);
      const outs = await outcomesOf([lowId]);
      expect(outs).toEqual([expect.objectContaining({ outcome: 'linked' })]);
      expect((await incidentsOf(pod))[0].detection_count).toBe(4);
    } finally {
      await admin.query('DELETE FROM detections WHERE detection_id = $1', [lowId]);
    }
  });

  it('reopen: a closed incident extended by a recent late detection is open again with reopen_count 1', async () => {
    const f = loadFixtureFile('pid-reuse');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    const start = Date.parse(f.start);
    let now = start + 60_000;
    const loop = makeLoop(pool, () => now);
    await drain(loop);
    now = start + 20 * 60_000; // 20 minutes of silence: the sweep closes it
    await loop.runPass();
    expect((await incidentsOf(pod))[0]).toMatchObject({ status: 'closed', reopen_count: 0 });
    expect((await incidentsOf(pod))[0].closed_at).not.toBeNull();

    // An event from 12 minutes after the start, delivered only now.
    const eventId = randomUUID();
    await admin.query(
      `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, pod_uid, namespace, pod, enrichment_status)
       VALUES ($1, $2, 'test', 'Notice', 5, 'test', '{}', $3, 'payments', 'p', 'enriched')`,
      [eventId, new Date(start + 12 * 60_000).toISOString(), pod],
    );
    await insertDetection(admin, { id: randomUUID(), eventId, ruleId: 'KS-RT-012', category: 'suspicious_network', stage: 'discovery', score: 50 });
    await loop.runPass();
    const inc = (await incidentsOf(pod))[0];
    expect(inc).toMatchObject({ status: 'open', reopen_count: 1, detection_count: 4, closed_at: null });
    expect(inc.explanation.timeline.some((t: { rule_id: string }) => t.rule_id === 'KS-RT-012')).toBe(true);
  });

  it('posture: never opens an incident, is skipped_posture, and raises the score of the pod incident it predates', async () => {
    const f = loadFixtureFile('pid-reuse');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    const start = Date.parse(f.start);
    const loop = makeLoop(pool, () => start + 60_000);
    await drain(loop);
    expect((await incidentsOf(pod))[0].risk_score).toBe(96);

    const p1 = await insertPosture(admin, pod, 'KS-CFG-001', start - 3_600_000);
    const p2 = await insertPosture(admin, pod, 'KS-CFG-008', start - 3_600_000);
    const after = await insertPosture(admin, pod, 'KS-CFG-003', start + 3_600_000); // after the incident: does not count
    await drain(loop);
    expect(await outcomesOf([p1, p2, after])).toEqual(expect.arrayContaining([expect.objectContaining({ outcome: 'skipped_posture' })]));
    expect((await outcomesOf([p1, p2, after])).every((o) => o.outcome === 'skipped_posture')).toBe(true);
    const inc = (await incidentsOf(pod))[0];
    expect(inc.risk_score).toBe(100); // 96 + 10, clamped
    const posture = (await admin.query(`SELECT points, detail FROM incident_risk_factors WHERE incident_id = $1 AND factor_key = 'posture'`, [inc.id])).rows[0];
    expect(posture.points).toBe(10);
    expect(posture.detail.checks).toEqual(['KS-CFG-001', 'KS-CFG-008']);

    // A posture finding alone, on a pod with no incident, opens nothing.
    const lonely = `test-p3-${randomUUID()}`;
    podsCreated.push(lonely);
    const only = await insertPosture(admin, lonely, 'KS-CFG-001', start);
    await drain(loop);
    expect(await incidentsOf(lonely)).toHaveLength(0);
    expect(await outcomesOf([only])).toEqual([expect.objectContaining({ outcome: 'skipped_posture' })]);
  });

  it('unenriched: a missing-enrichment detection waits, then is skipped_unenriched; not_applicable is skipped at once', async () => {
    const mk = async (status: string) => {
      const eventId = randomUUID();
      await admin.query(
        `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, container_id, enrichment_status)
         VALUES ($1, now(), 'test', 'Notice', 5, 'test', '{}', 'abcabcabcabc', $2)`,
        [eventId, status],
      );
      const id = randomUUID();
      await insertDetection(admin, { id, eventId, ruleId: 'KS-RT-001', category: 'shell_execution', stage: 'execution', score: 80 });
      return { id, eventId };
    };
    const missing = await mk('missing');
    const na = await mk('not_applicable');
    try {
      let now = Date.now();
      const loop = makeLoop(pool, () => now);
      await loop.runPass();
      expect(await outcomesOf([missing.id])).toEqual([]); // still waiting for Phase 2's backfill
      expect(await outcomesOf([na.id])).toEqual([expect.objectContaining({ outcome: 'skipped_unenriched' })]);
      now += TEST_CONFIG.waitEnrichMs + 1000;
      await loop.runPass();
      expect(await outcomesOf([missing.id])).toEqual([expect.objectContaining({ outcome: 'skipped_unenriched' })]);
    } finally {
      await admin.query('DELETE FROM events WHERE event_id = ANY($1::uuid[])', [[missing.eventId, na.eventId]]);
    }
  });

  it('the same detections processed again change nothing (idempotent passes)', async () => {
    const f = loadFixtureFile('kill-chain');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    const loop = makeLoop(pool, () => Date.parse(f.start) + 60_000);
    await drain(loop);
    const snap = async () => {
      const i = (await incidentsOf(pod)).map(({ updated_at: _u, ...rest }) => rest);
      const o = await outcomesOf([...ins.detectionIds.values()]);
      return { i, o: o.sort((a, b) => (a.detection_id < b.detection_id ? -1 : 1)) };
    };
    const before = await snap();
    // Force a re-run of the pod: forget its outcomes (as if the commit had been lost).
    await admin.query('DELETE FROM detection_outcomes WHERE detection_id = ANY($1::uuid[])', [[...ins.detectionIds.values()]]);
    await drain(loop);
    expect(await snap()).toEqual(before);
  });

  it('a failing pod is retried, then its detections are recorded skipped_error after 5 attempts; other pods keep working', async () => {
    const f = loadFixtureFile('two-pods');
    const ins = track(await insertFixture(admin, f));
    const [badPod, goodPod] = [...ins.podUids.values()];
    // Break processing for one pod only, inside the database: links to its incidents fail.
    await admin.query(`
      CREATE OR REPLACE FUNCTION ks_test_fail_pod() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM incidents WHERE id = NEW.incident_id AND pod_uid = '${badPod}') THEN
          RAISE EXCEPTION 'drill: processing of this pod fails on purpose';
        END IF;
        RETURN NEW;
      END $$`);
    await admin.query('CREATE TRIGGER ks_test_fail_pod BEFORE INSERT ON incident_detections FOR EACH ROW EXECUTE FUNCTION ks_test_fail_pod()');
    try {
      const loop = makeLoop(pool, () => Date.parse(f.start) + 60_000);
      const stats = [];
      for (let i = 0; i < 5; i++) stats.push(await loop.runPass());
      expect(stats.map((s) => s.podsFailed >= 1)).toEqual([true, true, true, true, true]);
      expect(await incidentsOf(goodPod!)).toHaveLength(1);
      expect(await incidentsOf(badPod!)).toHaveLength(0);
      const badIds = f.detections.filter((d) => ins.podUids.get(f.events.find((e) => e.event_id === d.event_id)!.pod_uid) === badPod).map((d) => ins.detectionIds.get(d.detection_id)!);
      const outs = await outcomesOf(badIds);
      expect(outs).toHaveLength(badIds.length);
      expect(new Set(outs.map((o) => o.outcome))).toEqual(new Set(['skipped_error']));
      expect(outs[0].note).toMatch(/error|P0001/i);
      expect(outs[0].note).not.toMatch(/drill|bash|curl/); // a class and a code, never data
    } finally {
      await admin.query('DROP TRIGGER IF EXISTS ks_test_fail_pod ON incident_detections');
      await admin.query('DROP FUNCTION IF EXISTS ks_test_fail_pod()');
    }
  });

  it('the cap bites with a tiny configured value: links stop, the rest are skipped_cap and counted', async () => {
    const f = loadFixtureFile('kill-chain');
    const ins = track(await insertFixture(admin, f));
    const pod = [...ins.podUids.values()][0]!;
    await drain(makeLoop(pool, () => Date.parse(f.start) + 60_000, { ...TEST_CONFIG, maxDetections: 3 }));
    const inc = (await incidentsOf(pod))[0];
    expect(inc).toMatchObject({ detection_count: 3, dropped_count: 6 });
    const outs = await outcomesOf([...ins.detectionIds.values()]);
    expect(outs.filter((o) => o.outcome === 'skipped_cap')).toHaveLength(6);
    expect(inc.explanation.limits.join(' ')).toMatch(/6 further detections were not linked/);
  });
});

describe('the lock', () => {
  it('a second holder is refused while the first holds it, and gets it after release', async () => {
    const a = new AdvisoryLock(correlatorUrl());
    const b = new AdvisoryLock(correlatorUrl());
    expect(await a.acquire()).toBe(true);
    expect(await b.acquire()).toBe(false);
    await a.release();
    expect(await b.acquire()).toBe(true);
    await b.release();
  });
});
