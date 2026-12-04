// Integration-test helpers: insert fixture scenarios as real events and detections
// in kubeshield_test (as the admin user, the way the worker would), and build a
// correlator loop that connects as the real ks_correlator role.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import type { GroupConfig } from '@kubeshield/correlation';
import { withDatabase } from '@kubeshield/shared';
import { poolOptions } from './config.js';
import { CorrelatorLoop } from './loop.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseScoring } from '@kubeshield/correlation';

export const TEST_DB = 'kubeshield_test';
export const adminUrl = () => withDatabase(process.env.DATABASE_URL!, TEST_DB);
export const correlatorUrl = () => withDatabase(process.env.CORRELATOR_DATABASE_URL!, TEST_DB);
export const apiUrl = () => withDatabase(process.env.API_DATABASE_URL!, TEST_DB);

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export function scoringConfig() {
  const r = parseScoring(readFileSync(`${ROOT}rules/scoring.yaml`, 'utf8'));
  if (!r.ok) throw new Error(r.error);
  return r.config;
}

export interface FixtureLike {
  start: string;
  pods: { pod_uid: string; namespace: string; pod_name: string; workload_kind: string; workload_name: string; privileged: boolean; container_id: string }[];
  events: { event_id: string; event_time: string; part?: string; pod_uid: string; container_id: string; process: { pid: number | null; ppid: number | null; name: string | null; parentName: string | null; exePath: string | null; cmdline: string | null; pidView: string | null } }[];
  detections: { detection_id: string; event_id: string; rule_id: string; category: string; stage: string; score: number; suppressed: boolean; reason: string }[];
}

export function loadFixtureFile(name: string): FixtureLike {
  return JSON.parse(readFileSync(`${ROOT}packages/correlation/fixtures/${name}.json`, 'utf8')) as FixtureLike;
}

export interface Inserted {
  podUids: Map<string, string>; // fixture pod_uid -> test pod_uid
  detectionIds: Map<string, string>; // fixture id -> test id
  eventIds: Map<string, string>;
}

/**
 * Inserts a fixture's events and detections with fresh ids and pod uids, shifted in time.
 * `filter` picks which events (and their detections) to insert, so a scenario can arrive in parts.
 */
export async function insertFixture(
  db: pg.Pool | pg.PoolClient,
  f: FixtureLike,
  opts: { shiftMs?: number; filter?: (e: FixtureLike['events'][number]) => boolean; reuse?: Inserted; idFor?: (fixtureId: string) => string } = {},
): Promise<Inserted> {
  const ins: Inserted = opts.reuse ?? { podUids: new Map(), detectionIds: new Map(), eventIds: new Map() };
  for (const p of f.pods) if (!ins.podUids.has(p.pod_uid)) ins.podUids.set(p.pod_uid, `test-p3-${randomUUID()}`);
  const pods = new Map(f.pods.map((p) => [p.pod_uid, p]));
  for (const e of f.events) {
    if (opts.filter && !opts.filter(e)) continue;
    const dets = f.detections.filter((d) => d.event_id === e.event_id);
    if (dets.length === 0) continue;
    const pod = pods.get(e.pod_uid)!;
    const eventId = randomUUID();
    ins.eventIds.set(e.event_id, eventId);
    const pr = e.process;
    const outputFields = pr.pidView === 'container'
      ? { 'proc.vpid': pr.pid, 'proc.pvpid': pr.ppid, 'proc.pname': pr.parentName, 'proc.exepath': pr.exePath }
      : {};
    await db.query(
      `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, namespace, pod, container_id,
                           proc_name, proc_cmdline, proc_pid, proc_ppid, origin, pod_uid, workload_kind, workload_name,
                           workload_privileged, enrichment_status, enriched_at, detected_at)
       VALUES ($1, $2, 'test', 'Notice', 5, 'test', $3, $4, $5, $6, $7, $8, $9, $10, 'runtime', $11, $12, $13, $14, 'enriched', now(), now())`,
      [
        eventId, new Date(Date.parse(e.event_time) + (opts.shiftMs ?? 0)).toISOString(), JSON.stringify({ output_fields: outputFields }),
        pod.namespace, pod.pod_name, e.container_id, pr.name, pr.cmdline,
        pr.pid === null ? null : pr.pid + 48_000, pr.ppid === null ? null : pr.ppid + 48_000,
        ins.podUids.get(e.pod_uid), pod.workload_kind, pod.workload_name, pod.privileged,
      ],
    );
    for (const d of dets) {
      const id = opts.idFor ? opts.idFor(d.detection_id) : randomUUID();
      ins.detectionIds.set(d.detection_id, id);
      await insertDetection(db, { id, eventId, ruleId: d.rule_id, category: d.category, stage: d.stage, score: d.score, suppressed: d.suppressed, reason: d.reason });
    }
  }
  return ins;
}

export async function insertDetection(
  db: pg.Pool | pg.PoolClient,
  d: { id: string; eventId: string; ruleId: string; category: string; stage: string; score: number; suppressed?: boolean; reason?: string },
): Promise<void> {
  const severity = d.score >= 75 ? 'critical' : d.score >= 50 ? 'high' : d.score >= 25 ? 'medium' : 'low';
  await db.query(
    `INSERT INTO detections (detection_id, event_id, rule_id, rule_version, category, stage, score_base, score_final, severity, reason, suppressed, suppression_id)
     VALUES ($1, $2, $3, 1, $4, $5, $6, $6, $7, $8, $9, $10)`,
    [d.id, d.eventId, d.ruleId, d.category, d.stage, d.score, severity, d.reason ?? 'test reason', d.suppressed ?? false, d.suppressed ? 'SUP-TEST' : null],
  );
}

/** A posture (configuration) finding on a pod, at a given time. */
export async function insertPosture(db: pg.Pool, podUid: string, ruleId: string, atMs: number): Promise<string> {
  const eventId = randomUUID();
  await db.query(
    `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw, origin, pod_uid, enrichment_status, detected_at)
     VALUES ($1, $2, 'K8S Config: test', 'Warning', 4, 'test', '{}', 'k8s-watch', $3, 'enriched', now())`,
    [eventId, new Date(atMs).toISOString(), podUid],
  );
  const id = randomUUID();
  await insertDetection(db, { id, eventId, ruleId, category: 'config_violation', stage: 'privilege_escalation', score: 80 });
  return id;
}

export const TEST_CONFIG: GroupConfig = { quietMs: 900_000, minOpenScore: 25, maxDetections: 5000, waitEnrichMs: 600_000, linkBackMs: 3_600_000 };

export function makeLoop(pool: pg.Pool, clock: () => number, config: GroupConfig = TEST_CONFIG, ruleNames = new Map<string, string>()) {
  return new CorrelatorLoop({
    pool, config, batchSize: 10_000, maxAttempts: 5, scoring: () => scoringConfig(), ruleNames: () => ruleNames, clock,
    logger: pino({ level: 'silent' }),
  });
}

export const correlatorPool = () => new pg.Pool(poolOptions(correlatorUrl()));
