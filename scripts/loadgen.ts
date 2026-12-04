// Drill and performance helper: fills a SEPARATE database with many detections
// that have no outcome yet, straight into Postgres (no ingest, no worker).
//
//   node --env-file=.env --import tsx scripts/loadgen.ts <database> [pods=50] [detections=10000]
//
// It refuses the dev database named in DATABASE_URL. Each pod gets copies of the
// kill-chain fixture, 20 minutes apart (separate incidents), until the total is reached.
// The database is created and migrated if needed.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withDatabase } from '@kubeshield/shared';
import { migrate } from '../tools/migrate/src/migrate.js';
import { syncRolePasswords } from '../tools/migrate/src/roles.js';
import { loadFixtureFile } from '../services/correlator/src/testdb.js';

const [dbName, podsArg, totalArg] = process.argv.slice(2);
const devUrl = process.env.DATABASE_URL;
if (!dbName || !/^kubeshield_[a-z0-9_]+$/.test(dbName) || !devUrl) {
  console.error('usage: loadgen.ts <kubeshield_something> [pods] [detections]   (needs DATABASE_URL)');
  process.exit(2);
}
if (new URL(devUrl).pathname.slice(1) === dbName) {
  console.error('refusing to load test data into the dev database');
  process.exit(2);
}
const pods = Number(podsArg ?? 50);
const total = Number(totalArg ?? 10_000);

const admin = new pg.Client({ connectionString: devUrl });
await admin.connect();
if ((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])).rowCount === 0) await admin.query(`CREATE DATABASE ${dbName}`);
await admin.end();
const url = withDatabase(devUrl, dbName);
await migrate(url);
await syncRolePasswords(devUrl);

const f = loadFixtureFile('kill-chain');
const perCopy = f.detections.length;
const copies = Math.ceil(total / pods / perCopy);
const start = Date.parse('2026-02-01T00:00:00Z');
const events: unknown[] = [];
const detections: unknown[] = [];
let made = 0;
for (let p = 0; p < pods && made < total; p++) {
  const podUid = `load-${String(p).padStart(3, '0')}-${randomUUID().slice(0, 8)}`;
  for (let c = 0; c < copies && made < total; c++) {
    const shift = c * 20 * 60_000 + p * 1000;
    for (const e of f.events) {
      const dets = f.detections.filter((d) => d.event_id === e.event_id);
      const eventId = randomUUID();
      const pr = e.process;
      events.push({
        event_id: eventId, occurred_at: new Date(Date.parse(e.event_time) - Date.parse(f.start) + start + shift).toISOString(),
        raw: { output_fields: { 'proc.vpid': pr.pid, 'proc.pvpid': pr.ppid, 'proc.pname': pr.parentName, 'proc.exepath': pr.exePath } },
        namespace: 'payments', pod: `load-pod-${p}`, container_id: 'aaaaaaaaaaaa', proc_name: pr.name, proc_cmdline: pr.cmdline,
        proc_pid: pr.pid, proc_ppid: pr.ppid, pod_uid: podUid,
      });
      for (const d of dets) {
        if (made >= total) break;
        detections.push({
          detection_id: randomUUID(), event_id: eventId, rule_id: d.rule_id, category: d.category, stage: d.stage,
          score: d.score, severity: d.score >= 75 ? 'critical' : d.score >= 50 ? 'high' : d.score >= 25 ? 'medium' : 'low', reason: d.reason,
        });
        made++;
      }
    }
  }
}

const db = new pg.Client({ connectionString: url });
await db.connect();
const chunk = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
for (const part of chunk(events, 2000)) {
  await db.query(
    `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, namespace, pod, container_id,
                         proc_name, proc_cmdline, proc_pid, proc_ppid, origin, pod_uid, workload_kind, workload_name,
                         workload_privileged, enrichment_status, enriched_at, detected_at)
     SELECT x.event_id, x.occurred_at, 'load', 'Notice', 5, 'load', x.raw, x.namespace, x.pod, x.container_id, x.proc_name,
            x.proc_cmdline, x.proc_pid, x.proc_ppid, 'runtime', x.pod_uid, 'Deployment', 'load', false, 'enriched', now(), now()
       FROM jsonb_to_recordset($1::jsonb) AS x(event_id uuid, occurred_at timestamptz, raw jsonb, namespace text, pod text,
            container_id text, proc_name text, proc_cmdline text, proc_pid int, proc_ppid int, pod_uid text)`,
    [JSON.stringify(part)],
  );
}
for (const part of chunk(detections, 2000)) {
  await db.query(
    `INSERT INTO detections (detection_id, event_id, rule_id, rule_version, category, stage, score_base, score_final, severity, reason)
     SELECT x.detection_id, x.event_id, x.rule_id, 1, x.category, x.stage, x.score, x.score, x.severity, x.reason
       FROM jsonb_to_recordset($1::jsonb) AS x(detection_id uuid, event_id uuid, rule_id text, category text, stage text, score int, severity text, reason text)`,
    [JSON.stringify(part)],
  );
}
const { rows } = await db.query(
  `SELECT count(*)::int AS n, count(DISTINCT e.pod_uid)::int AS pods FROM detections d JOIN events e USING (event_id)
    WHERE NOT EXISTS (SELECT 1 FROM detection_outcomes o WHERE o.detection_id = d.detection_id)`,
);
await db.end();
console.log(`${dbName}: ${rows[0].n} detections without an outcome across ${rows[0].pods} pods (${events.length} events added)`);
