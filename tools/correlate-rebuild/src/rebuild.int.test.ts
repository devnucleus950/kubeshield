// correlate:rebuild against Postgres, in its OWN database (a rebuild covers a whole
// database, so it must not share kubeshield_test with other tests' leftovers).
// The live correlator (as ks_correlator) processes every scenario in parts, with a
// merge and a reopen; the rebuild must then give the same rows. Also proves the
// comparison catches real differences, that a dry run writes nothing, and that
// --apply refuses while the lock is held and without confirmation.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '@kubeshield/shared';
import { pino } from 'pino';
import { AdvisoryLock, REPO_ROOT, poolOptions, resolveFromRoot, ruleNamesReloader } from '@kubeshield/correlator';
import { insertDetection, insertFixture, insertPosture, loadFixtureFile, makeLoop, scoringConfig, TEST_CONFIG } from '@kubeshield/correlator/testdb';
import { migrate } from '@kubeshield/migrate';
import { apply, differences, dryRun, lockHeldElsewhere, type RebuildContext } from './rebuild.js';

const DB = 'kubeshield_rebuild_test';
const devUrl = () => process.env.DATABASE_URL!;
const adminUrl = () => withDatabase(devUrl(), DB);
const correlatorUrl = () => withDatabase(process.env.CORRELATOR_DATABASE_URL!, DB);

let admin: pg.Pool;
let pool: pg.Pool;
const T = Date.parse(loadFixtureFile('kill-chain').start);
const NOW = T + 26 * 60_000;
// The real rule catalogue, as the CLI loads it (explanations show rule names).
let names = new Map<string, string>();
const ctx = (nowMs = NOW): RebuildContext => ({ config: TEST_CONFIG, scoring: scoringConfig(), ruleNames: names, nowMs });
const liveLoop = (clock: () => number) => makeLoop(pool, clock, TEST_CONFIG, names);

async function drain(loop: ReturnType<typeof makeLoop>) {
  for (let i = 0; i < 3; i++) await loop.runPass();
}

/** A fingerprint of every Phase 3 row, to prove "changes nothing". */
async function fingerprint(): Promise<string> {
  const parts: string[] = [];
  for (const t of ['incidents', 'incident_detections', 'incident_processes', 'incident_risk_factors', 'detection_outcomes']) {
    const { rows } = await admin.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`);
    parts.push(`${t}:${rows[0].n}:${rows[0].h}`);
  }
  return parts.join(' ');
}

function cli(args: string[]) {
  const r = spawnSync(process.execPath, ['--env-file=.env', '--import', 'tsx', 'tools/correlate-rebuild/src/cli.ts', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, CORRELATOR_DATABASE_URL: correlatorUrl() },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function event(podUid: string | null, atMs: number, enrichment: string): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, pod_uid, namespace, pod, enrichment_status)
     VALUES ($1, $2, 'test', 'Notice', 5, 'test', '{}', $3, $4, $5, $6)`,
    [id, new Date(atMs).toISOString(), podUid, podUid ? 'payments' : null, podUid ? 'p' : null, enrichment],
  );
  return id;
}

beforeAll(async () => {
  const root = new pg.Client({ connectionString: devUrl() });
  await root.connect();
  await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await root.query(`CREATE DATABASE ${DB}`);
  await root.end();
  await migrate(adminUrl());
  admin = new pg.Pool({ connectionString: adminUrl(), max: 2 });
  pool = new pg.Pool(poolOptions(correlatorUrl()));
  const reloader = ruleNamesReloader({ rules: resolveFromRoot('rules/detections.yaml'), suppressions: resolveFromRoot('rules/suppressions.yaml') }, pino({ level: 'silent' }));
  expect(await reloader.check()).toBe(true);
  names = reloader.current!;
  expect(names.size).toBeGreaterThan(10);

  // Live: everything except the late parts arrives first...
  const bridge = loadFixtureFile('late-bridge');
  const bridgeIns = await insertFixture(admin, bridge, { filter: (e) => e.part === 'bursts' });
  const kc = await insertFixture(admin, loadFixtureFile('kill-chain'));
  await insertFixture(admin, loadFixtureFile('two-pods'));
  const pr = await insertFixture(admin, loadFixtureFile('pid-reuse'));
  await insertFixture(admin, loadFixtureFile('benign-noise'));
  const kcPod = [...kc.podUids.values()][0]!;
  await insertPosture(admin, kcPod, 'KS-CFG-001', T - 60_000);
  await insertDetection(admin, { id: randomUUID(), eventId: await event(kcPod, T + 5_000, 'enriched'), ruleId: 'KS-RT-004', category: 'sensitive_file_access', stage: 'credential_access', score: 80, suppressed: true });
  await insertDetection(admin, { id: randomUUID(), eventId: await event(null, T, 'not_applicable'), ruleId: 'KS-RT-001', category: 'shell_execution', stage: 'execution', score: 50 });
  await insertDetection(admin, { id: randomUUID(), eventId: await event(null, T, 'missing'), ruleId: 'KS-RT-001', category: 'shell_execution', stage: 'execution', score: 50 });
  let now = T + 25 * 60_000;
  const loop = liveLoop(() => now);
  await drain(loop);

  // ...then the late bridge (merges two incidents) and a late pid-reuse detection (reopens it).
  await insertFixture(admin, bridge, { filter: (e) => e.part === 'late', reuse: bridgeIns });
  const prPod = [...pr.podUids.values()][0]!;
  await insertDetection(admin, { id: randomUUID(), eventId: await event(prPod, T + 12 * 60_000, 'enriched'), ruleId: 'KS-RT-012', category: 'suspicious_network', stage: 'discovery', score: 50 });
  now = NOW;
  await drain(loop);
}, 60_000);

afterAll(async () => {
  await pool?.end();
  await admin?.end();
});

describe('correlate:rebuild', () => {
  it('the live run really produced a merge, a reopen and every outcome kind this test needs', async () => {
    const { rows } = await admin.query(
      `SELECT count(*) FILTER (WHERE merged_into IS NULL)::int AS live, count(*) FILTER (WHERE merged_into IS NOT NULL)::int AS merged,
              max(reopen_count)::int AS reopens FROM incidents`,
    );
    expect(rows[0]).toEqual({ live: 5, merged: 1, reopens: 1 });
    const kinds = (await admin.query('SELECT DISTINCT outcome FROM detection_outcomes ORDER BY 1')).rows.map((r) => r.outcome);
    expect(kinds).toEqual(['linked', 'skipped_low', 'skipped_posture', 'skipped_suppressed', 'skipped_unenriched']);
  });

  it('dry run: zero differences from the live result, row for row, and writes nothing', async () => {
    const before = await fingerprint();
    const r = await dryRun(pool, ctx());
    expect(r.differing).toEqual([]);
    expect(r.onlyLive).toEqual([]);
    expect(r.onlyRebuilt).toEqual([]);
    expect(r.outcomeDiffs).toBe(0);
    expect(differences(r)).toBe(0);
    expect(r).toMatchObject({ same: 5, live: { incidents: 5, merged: 1, pending: 0 }, rebuilt: { incidents: 5, waiting: 1 } });
    expect(await fingerprint()).toBe(before);
    // The temporary tables went with the rolled-back transaction.
    const c = await pool.connect();
    try {
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_class WHERE relpersistence = 't'`)).rows[0].n).toBe(0);
    } finally {
      c.release();
    }
  });

  it('the comparison catches a changed score, a changed tree row, a lost outcome and a moved link', async () => {
    const inc = (await admin.query(`SELECT id, first_detection_id::text AS f FROM incidents WHERE merged_into IS NULL ORDER BY first_detection_id LIMIT 1`)).rows[0];

    await admin.query('UPDATE incidents SET risk_score = risk_score - 1 WHERE id = $1', [inc.id]);
    let r = await dryRun(pool, ctx());
    expect(r.differing).toEqual([{ firstDetectionId: inc.f, fields: ['risk_score'] }]);
    await admin.query('UPDATE incidents SET risk_score = risk_score + 1 WHERE id = $1', [inc.id]);

    const node = (await admin.query('SELECT node_id, cmdline FROM incident_processes WHERE incident_id = $1 ORDER BY node_id LIMIT 1', [inc.id])).rows[0];
    await admin.query('UPDATE incident_processes SET cmdline = $3 WHERE incident_id = $1 AND node_id = $2', [inc.id, node.node_id, 'edited']);
    r = await dryRun(pool, ctx());
    expect(r.differing).toEqual([{ firstDetectionId: inc.f, fields: ['processes'] }]);
    await admin.query('UPDATE incident_processes SET cmdline = $3 WHERE incident_id = $1 AND node_id = $2', [inc.id, node.node_id, node.cmdline]);

    const out = (await admin.query(`SELECT * FROM detection_outcomes WHERE outcome = 'skipped_low' LIMIT 1`)).rows[0];
    await admin.query('DELETE FROM detection_outcomes WHERE detection_id = $1', [out.detection_id]);
    r = await dryRun(pool, ctx());
    expect(r).toMatchObject({ outcomeDiffs: 1, live: { pending: 1 }, outcomeSamples: [{ detectionId: out.detection_id, live: null, rebuilt: 'skipped_low' }] });
    await admin.query('INSERT INTO detection_outcomes (detection_id, outcome, incident_id, note, decided_at) VALUES ($1, $2, $3, $4, $5)', [
      out.detection_id, out.outcome, out.incident_id, out.note, out.decided_at,
    ]);

    // Moving one link to another incident changes both link sets.
    const two = (await admin.query(`SELECT id FROM incidents WHERE merged_into IS NULL ORDER BY first_detection_id LIMIT 2`)).rows;
    const link = (await admin.query('SELECT detection_id FROM incident_detections WHERE incident_id = $1 ORDER BY detection_id DESC LIMIT 1', [two[0].id])).rows[0];
    await admin.query('UPDATE incident_detections SET incident_id = $2 WHERE detection_id = $1', [link.detection_id, two[1].id]);
    r = await dryRun(pool, ctx());
    expect([r.onlyLive.length, r.onlyRebuilt.length]).toEqual([2, 2]);
    await admin.query('UPDATE incident_detections SET incident_id = $2 WHERE detection_id = $1', [link.detection_id, two[0].id]);

    expect(differences(await dryRun(pool, ctx()))).toBe(0);
  });

  it('a status the live correlator has not swept yet counts as a difference', async () => {
    const r = await dryRun(pool, ctx(NOW + 60 * 60_000)); // an hour later: everything should be closed
    expect(r.differing.length).toBeGreaterThan(0);
    expect(r.differing.every((d) => d.fields.join() === 'status')).toBe(true);
  });

  it('--apply refuses while the correlator lock is held, and without --yes; neither changes anything', async () => {
    const before = await fingerprint();
    const holder = new AdvisoryLock(correlatorUrl());
    expect(await holder.acquire()).toBe(true);
    try {
      expect(await lockHeldElsewhere(pool, 727_003)).toBe(true);
      const held = cli(['--apply', '--yes']);
      expect(held.code).toBe(2);
      expect(held.err).toContain('refusing to apply');
    } finally {
      await holder.release();
    }
    expect(await lockHeldElsewhere(pool, 727_003)).toBe(false);
    const unconfirmed = cli(['--apply']); // stdin is not a terminal
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.err).toContain('--apply --yes');
    expect(cli(['--yes']).code).toBe(1); // --yes alone is a usage error
    expect(await fingerprint()).toBe(before);
  }, 60_000);

  it('apply: empties and refills the tables; the result has no tombstones and equals a fresh dry run', async () => {
    const holder = new AdvisoryLock(correlatorUrl());
    expect(await holder.acquire()).toBe(true);
    try {
      const done = await apply(pool, ctx());
      expect(done).toMatchObject({ deletedIncidents: 6, incidents: 5, waiting: 1 });
    } finally {
      await holder.release();
    }
    const { rows } = await admin.query('SELECT count(*)::int AS n, count(merged_into)::int AS merged, max(reopen_count)::int AS reopens FROM incidents');
    expect(rows[0]).toEqual({ n: 5, merged: 0, reopens: 0 });
    const r = await dryRun(pool, ctx());
    expect(differences(r)).toBe(0);
    expect(r.same).toBe(5);
  });

  it('the CLI: a dry run reports zero differences after the live correlator has swept, and --apply --yes rebuilds', async () => {
    // The CLI uses the real clock: let the live correlator sweep with it first.
    await liveLoop(() => Date.now()).runPass();
    const dry = cli([]);
    expect(dry.out).toContain('DRY RUN');
    expect(dry.out).toContain('RESULT: zero differences');
    expect(dry.code).toBe(0);
    const applied = cli(['--apply', '--yes']);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain('APPLIED: deleted 5 incidents');
    expect(differences(await dryRun(pool, ctx(Date.now())))).toBe(0);
  }, 60_000);
});
