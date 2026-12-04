// The correlator's database side. Reads evidence (events, detections); writes only
// the Phase 3 tables. All writes for one pod happen in ONE transaction: incidents,
// links, process trees, risk lines, explanations and outcomes. A crash redoes the
// pod's work instead of half-applying it. Parameterised SQL only.
//
// Ids: detection ids are uuids (compared as lowercase strings, the same order as
// Postgres). Times: events.occurred_at -> integer milliseconds at this boundary.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  decidePod,
  extractProcess,
  kindOfCategory,
  materializeIncident,
  type CorrDetection,
  type EnrichmentStatus,
  type GroupConfig,
  type IncidentFacts,
  type IncidentRef,
  type Outcome,
  type PodPlan,
  type ScoringConfig,
  type StoredIncident,
  type TreeInput,
} from '@kubeshield/correlation';

export type Queryable = Pick<pg.PoolClient, 'query'>;

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (d: Date | string) => (d instanceof Date ? d.getTime() : Date.parse(d));

// ---------------------------------------------------------------- the queue --

export interface QueuedDetection extends CorrDetection {
  createdAtMs: number;
  enrichment: EnrichmentStatus;
}

interface QueueRow {
  detection_id: string;
  rule_id: string;
  stage: string;
  score_final: number;
  category: string;
  suppressed: boolean;
  created_at: Date;
  event_id: string;
  occurred_at: Date;
  pod_uid: string | null;
  enrichment_status: EnrichmentStatus;
}

function toQueued(r: QueueRow): QueuedDetection {
  return {
    detectionId: r.detection_id,
    ruleId: r.rule_id,
    stage: r.stage,
    score: r.score_final,
    kind: kindOfCategory(r.category),
    suppressed: r.suppressed,
    reason: '',
    eventId: r.event_id,
    eventTimeMs: ms(r.occurred_at),
    podUid: r.pod_uid,
    createdAtMs: ms(r.created_at),
    enrichment: r.enrichment_status,
  };
}

const QUEUE_COLUMNS = `d.detection_id, d.rule_id, d.stage, d.score_final, d.category, d.suppressed, d.created_at,
            d.event_id, e.occurred_at, e.pod_uid, e.enrichment_status`;

/** Every detection, decided or not, in queue order (the rebuild tool starts from these). */
export async function fetchAllDetections(db: Queryable): Promise<QueuedDetection[]> {
  const { rows } = await db.query<QueueRow>(
    `SELECT ${QUEUE_COLUMNS} FROM detections d JOIN events e ON e.event_id = d.event_id ORDER BY d.created_at, d.detection_id`,
  );
  return rows.map(toQueued);
}

/**
 * Detections with no outcome yet, oldest first. Ones still waiting for Phase 2's
 * backfill (enrichment missing, younger than the wait) are left out so they never
 * block the head of the queue.
 */
export async function fetchQueue(db: Queryable, limit: number, waitCutoffMs: number): Promise<QueuedDetection[]> {
  const { rows } = await db.query<QueueRow>(
    `SELECT ${QUEUE_COLUMNS}
       FROM detections d
       JOIN events e ON e.event_id = d.event_id
      WHERE NOT EXISTS (SELECT 1 FROM detection_outcomes o WHERE o.detection_id = d.detection_id)
        AND NOT (e.enrichment_status = 'missing' AND e.pod_uid IS NULL AND d.created_at > $2)
      ORDER BY d.created_at, d.detection_id
      LIMIT $1`,
    [limit, iso(waitCutoffMs)],
  );
  return rows.map(toQueued);
}

export interface OutcomeRow {
  detectionId: string;
  outcome: Outcome;
  incidentId: string | null;
  note?: string | null;
}

/** Writes outcomes. `replace` updates existing rows (pod processing); otherwise existing rows win. */
export async function writeOutcomes(db: Queryable, rows: readonly OutcomeRow[], replace: boolean): Promise<void> {
  if (rows.length === 0) return;
  const json = JSON.stringify(
    rows.map((r) => ({ detection_id: r.detectionId, outcome: r.outcome, incident_id: r.incidentId, note: r.note ? r.note.slice(0, 200) : null })),
  );
  await db.query(
    `INSERT INTO detection_outcomes (detection_id, outcome, incident_id, note, decided_at)
     SELECT x.detection_id, x.outcome, x.incident_id, x.note, now()
       FROM jsonb_to_recordset($1::jsonb) AS x(detection_id uuid, outcome text, incident_id uuid, note text)
     ON CONFLICT (detection_id) DO ${
       replace
         ? `UPDATE SET outcome = EXCLUDED.outcome, incident_id = EXCLUDED.incident_id, note = EXCLUDED.note, decided_at = EXCLUDED.decided_at
             WHERE (detection_outcomes.outcome, detection_outcomes.incident_id) IS DISTINCT FROM (EXCLUDED.outcome, EXCLUDED.incident_id)`
         : 'NOTHING'
     }`,
    [json],
  );
}

// ----------------------------------------------------------- loading a pod --

export interface WindowDetection extends CorrDetection {
  podUid: string;
  namespace: string | null;
  podName: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  containerId: string | null;
  process: ReturnType<typeof extractProcess>;
}

interface WindowRow {
  detection_id: string;
  rule_id: string;
  stage: string;
  score_final: number;
  reason: string;
  event_id: string;
  occurred_at: Date;
  pod_uid: string;
  namespace: string | null;
  pod: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  container_id: string | null;
  proc_name: string | null;
  proc_cmdline: string | null;
  proc_pid: number | null;
  proc_ppid: number | null;
  proc_fields: Record<string, unknown> | null;
}

// Groupable = runtime (not a configuration finding), not suppressed, on this pod.
const GROUPABLE = `e.pod_uid = $1 AND d.category <> 'config_violation' AND NOT d.suppressed`;

/**
 * Walks back from `fromMs` to the start of its session: while a groupable detection
 * exists within the quiet period before the current start, move the start to it.
 */
export async function sessionStart(db: Queryable, podUid: string, fromMs: number, quietMs: number): Promise<number> {
  let start = fromMs;
  for (let i = 0; i < 10_000; i++) {
    const { rows } = await db.query<{ t: Date | null }>(
      `SELECT min(e.occurred_at) AS t FROM detections d JOIN events e ON e.event_id = d.event_id
        WHERE ${GROUPABLE} AND e.occurred_at >= $2 AND e.occurred_at < $3`,
      [podUid, iso(start - quietMs), iso(start)],
    );
    const t = rows[0]?.t;
    if (!t) return start;
    start = ms(t);
  }
  return start;
}

export async function loadWindow(db: Queryable, podUid: string, startMs: number | null): Promise<WindowDetection[]> {
  const { rows } = await db.query<WindowRow>(
    `SELECT d.detection_id, d.rule_id, d.stage, d.score_final, d.reason, e.event_id, e.occurred_at, e.pod_uid,
            e.namespace, e.pod, e.workload_kind, e.workload_name, e.container_id,
            e.proc_name, e.proc_cmdline, e.proc_pid, e.proc_ppid,
            jsonb_build_object(
              'proc.vpid', e.raw->'output_fields'->'proc.vpid',
              'proc.pvpid', e.raw->'output_fields'->'proc.pvpid',
              'proc.pname', e.raw->'output_fields'->'proc.pname',
              'proc.exepath', e.raw->'output_fields'->'proc.exepath') AS proc_fields
       FROM detections d JOIN events e ON e.event_id = d.event_id
      WHERE ${GROUPABLE} AND ($2::timestamptz IS NULL OR e.occurred_at >= $2)`,
    [podUid, startMs === null ? null : iso(startMs)],
  );
  return rows.map((r) => ({
    detectionId: r.detection_id,
    ruleId: r.rule_id,
    stage: r.stage,
    score: r.score_final,
    kind: 'runtime',
    suppressed: false,
    reason: r.reason,
    eventId: r.event_id,
    eventTimeMs: ms(r.occurred_at),
    podUid: r.pod_uid,
    namespace: r.namespace,
    podName: r.pod,
    workloadKind: r.workload_kind,
    workloadName: r.workload_name,
    containerId: r.container_id,
    process: extractProcess(r, r.proc_fields),
  }));
}

export async function loadPosture(db: Queryable, podUid: string): Promise<{ ruleId: string; eventTimeMs: number; suppressed: boolean }[]> {
  const { rows } = await db.query<{ rule_id: string; occurred_at: Date; suppressed: boolean }>(
    `SELECT d.rule_id, e.occurred_at, d.suppressed FROM detections d JOIN events e ON e.event_id = d.event_id
      WHERE e.pod_uid = $1 AND d.category = 'config_violation'`,
    [podUid],
  );
  return rows.map((r) => ({ ruleId: r.rule_id, eventTimeMs: ms(r.occurred_at), suppressed: r.suppressed }));
}

interface StoredRow {
  id: string;
  first_detection_id: string;
  first_event_time: Date;
  last_event_time: Date;
  created_at: Date;
  status: 'open' | 'closed';
  detection_ids: string[];
}

/** The pod's non-merged incidents that end at or after `startMs`, with their links. */
export async function loadStored(db: Queryable, podUid: string, startMs: number | null): Promise<StoredIncident[]> {
  const { rows } = await db.query<StoredRow>(
    `SELECT i.id, i.first_detection_id, i.first_event_time, i.last_event_time, i.created_at, i.status,
            coalesce(array_agg(l.detection_id) FILTER (WHERE l.detection_id IS NOT NULL), '{}') AS detection_ids
       FROM incidents i LEFT JOIN incident_detections l ON l.incident_id = i.id
      WHERE i.pod_uid = $1 AND i.merged_into IS NULL AND ($2::timestamptz IS NULL OR i.last_event_time >= $2)
      GROUP BY i.id`,
    [podUid, startMs === null ? null : iso(startMs)],
  );
  return rows.map((r) => ({
    id: r.id,
    firstDetectionId: r.first_detection_id,
    firstMs: ms(r.first_event_time),
    lastMs: ms(r.last_event_time),
    createdAtMs: ms(r.created_at),
    status: r.status,
    detectionIds: r.detection_ids,
  }));
}

/** The most recent incident on the pod that ended before `startMs` (link back candidate). */
export async function loadPrior(db: Queryable, podUid: string, startMs: number): Promise<{ id: string; firstMs: number; lastMs: number }[]> {
  const { rows } = await db.query<{ id: string; first_event_time: Date; last_event_time: Date }>(
    `SELECT id, first_event_time, last_event_time FROM incidents
      WHERE pod_uid = $1 AND merged_into IS NULL AND last_event_time < $2
      ORDER BY last_event_time DESC LIMIT 1`,
    [podUid, iso(startMs)],
  );
  return rows.map((r) => ({ id: r.id, firstMs: ms(r.first_event_time), lastMs: ms(r.last_event_time) }));
}

// ---------------------------------------------------- computing a pod plan --

export interface ComputeContext {
  config: GroupConfig;
  scoring: ScoringConfig;
  ruleNames: ReadonlyMap<string, string>;
  nowMs: number;
  treeLimits?: { maxNodes: number; maxDepth: number; maxCmdline: number };
}

export interface ComputedIncident {
  id: string;
  isNew: boolean;
  facts: IncidentFacts;
  pod: { podUid: string; namespace: string | null; podName: string | null; workloadKind: string | null; workloadName: string | null };
  status: 'open' | 'closed';
  reopened: boolean;
  previousId: string | null;
  mergedIds: string[];
  linkedIds: string[];
}

export interface ComputedPod {
  plan: PodPlan;
  incidents: ComputedIncident[];
  outcomes: OutcomeRow[];
  windowIds: string[];
}

/** Pure given its inputs: decides the pod and materializes every incident it touches. */
export function computePod(
  input: {
    window: readonly WindowDetection[];
    stored: readonly StoredIncident[];
    prior: readonly { id: string; firstMs: number; lastMs: number }[];
    posture: readonly { ruleId: string; eventTimeMs: number; suppressed: boolean }[];
  },
  ctx: ComputeContext,
  newId: () => string = randomUUID,
): ComputedPod {
  const plan = decidePod({ window: input.window, stored: input.stored, prior: input.prior, config: ctx.config, nowMs: ctx.nowMs });
  const ids = new Map<number, string>();
  for (const p of plan.incidents) if ('new' in p.ref) ids.set(p.ref.new, newId());
  const resolve = (r: IncidentRef) => ('existing' in r ? r.existing : ids.get(r.new)!);
  const byDetection = new Map(input.window.map((d) => [d.detectionId, d]));
  const lastOf = new Map<string, number>(input.prior.map((p) => [p.id, p.lastMs]));
  for (const p of plan.incidents) lastOf.set(resolve(p.ref), p.session.lastMs);

  const incidents: ComputedIncident[] = plan.incidents.map((p) => {
    const linked = p.session.linked;
    const linkedIds = new Set(linked.map((d) => d.detectionId));
    // One tree input per event behind a linked detection.
    const events = new Map<string, TreeInput>();
    for (const d of linked) {
      const w = byDetection.get(d.detectionId)!;
      const e = events.get(w.eventId);
      if (e) (e.detectionIds as string[]).push(w.detectionId);
      else events.set(w.eventId, { eventId: w.eventId, eventTimeMs: w.eventTimeMs, containerId: w.containerId, process: w.process, detectionIds: [w.detectionId] });
    }
    const first = byDetection.get(linked[0]!.detectionId)!;
    const pod = { podUid: first.podUid, namespace: first.namespace, podName: first.podName, workloadKind: first.workloadKind, workloadName: first.workloadName };
    const previousId = p.previous ? resolve(p.previous) : null;
    const facts = materializeIncident(
      {
        session: p.session,
        pod,
        events: [...events.values()],
        posture: input.posture,
        ruleNames: ctx.ruleNames,
        previousLastMs: previousId === null ? null : (lastOf.get(previousId) ?? null),
      },
      { scoring: ctx.scoring, maxDetections: ctx.config.maxDetections, treeLimits: ctx.treeLimits },
    );
    return {
      id: resolve(p.ref),
      isNew: 'new' in p.ref,
      facts,
      pod,
      status: p.status,
      reopened: p.reopened,
      previousId,
      mergedIds: p.mergedIds,
      linkedIds: [...linkedIds],
    };
  });

  const outcomes: OutcomeRow[] = [...plan.outcomes].map(([detectionId, o]) => ({
    detectionId,
    outcome: o.outcome,
    incidentId: o.incident ? resolve(o.incident) : null,
  }));
  return { plan, incidents, outcomes, windowIds: input.window.map((d) => d.detectionId) };
}

// ------------------------------------------------------------- writing it --

export async function writeIncident(db: Queryable, inc: ComputedIncident): Promise<void> {
  const f = inc.facts;
  await db.query(
    `INSERT INTO incidents (id, scope, pod_uid, namespace, pod_name, workload_kind, workload_name, status,
                            first_event_time, last_event_time, first_detection_id, detection_count, dropped_count,
                            stages, peak_score, risk_score, risk_band, title, summary, explanation, tree_truncated,
                            merged_into, previous_incident_id, reopen_count, logic_version, created_at, updated_at, closed_at)
     VALUES ($1, 'pod', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20,
             NULL, $21, $22, $23, now(), now(), CASE WHEN $7 = 'closed' THEN now() END)
     ON CONFLICT (id) DO UPDATE SET
       namespace = EXCLUDED.namespace, pod_name = EXCLUDED.pod_name,
       workload_kind = EXCLUDED.workload_kind, workload_name = EXCLUDED.workload_name,
       status = EXCLUDED.status, first_event_time = EXCLUDED.first_event_time, last_event_time = EXCLUDED.last_event_time,
       first_detection_id = EXCLUDED.first_detection_id, detection_count = EXCLUDED.detection_count,
       dropped_count = EXCLUDED.dropped_count, stages = EXCLUDED.stages, peak_score = EXCLUDED.peak_score,
       risk_score = EXCLUDED.risk_score, risk_band = EXCLUDED.risk_band, title = EXCLUDED.title, summary = EXCLUDED.summary,
       explanation = EXCLUDED.explanation, tree_truncated = EXCLUDED.tree_truncated,
       previous_incident_id = EXCLUDED.previous_incident_id,
       reopen_count = incidents.reopen_count + EXCLUDED.reopen_count,
       logic_version = EXCLUDED.logic_version, updated_at = now(),
       closed_at = CASE WHEN EXCLUDED.status = 'closed' THEN coalesce(incidents.closed_at, now()) END`,
    [
      inc.id, inc.pod.podUid, inc.pod.namespace, inc.pod.podName, inc.pod.workloadKind, inc.pod.workloadName, inc.status,
      iso(f.firstMs), iso(f.lastMs), f.firstDetectionId, f.detectionCount, f.droppedCount,
      f.stages, f.peakScore, f.risk.score, f.risk.band, f.explanation.title, f.explanation.summary, JSON.stringify(f.explanation),
      f.tree.truncated, inc.previousId, inc.reopened ? 1 : 0, f.logicVersion,
    ],
  );

  await db.query('DELETE FROM incident_risk_factors WHERE incident_id = $1', [inc.id]);
  await db.query(
    `INSERT INTO incident_risk_factors (incident_id, position, factor_key, label, points, detail)
     SELECT $1, x.position, x.factor_key, x.label, x.points, x.detail
       FROM jsonb_to_recordset($2::jsonb) AS x(position int, factor_key text, label text, points int, detail jsonb)`,
    [inc.id, JSON.stringify(f.risk.factors.map((r, i) => ({ position: i + 1, factor_key: r.key, label: r.label, points: r.points, detail: r.detail })))],
  );

  await db.query('DELETE FROM incident_processes WHERE incident_id = $1', [inc.id]);
  if (f.tree.nodes.length > 0) {
    await db.query(
      `INSERT INTO incident_processes (incident_id, node_id, container_id, pid, generation, parent_node_id, parent_pid,
                                       parent_missing, stub, is_root, name, parent_name, exe_path, cmdline,
                                       first_seen, last_seen, detection_count, detection_ids)
       SELECT $1, x.node_id, x.container_id, x.pid, x.generation, x.parent_node_id, x.parent_pid, x.parent_missing, x.stub,
              x.is_root, x.name, x.parent_name, x.exe_path, x.cmdline, x.first_seen, x.last_seen, x.detection_count, x.detection_ids
         FROM jsonb_to_recordset($2::jsonb) AS x(node_id int, container_id text, pid int, generation int, parent_node_id int,
              parent_pid int, parent_missing boolean, stub boolean, is_root boolean, name text, parent_name text,
              exe_path text, cmdline text, first_seen timestamptz, last_seen timestamptz, detection_count int, detection_ids uuid[])`,
      [
        inc.id,
        JSON.stringify(
          f.tree.nodes.map((n) => ({
            node_id: n.nodeId, container_id: n.containerId, pid: n.pid, generation: n.generation, parent_node_id: n.parentNodeId,
            parent_pid: n.parentPid, parent_missing: n.parentMissing, stub: n.stub, is_root: n.isRoot, name: n.name,
            parent_name: n.parentName, exe_path: n.exePath, cmdline: n.cmdline, first_seen: iso(n.firstSeenMs),
            last_seen: iso(n.lastSeenMs), detection_count: n.detectionCount, detection_ids: n.detectionIds,
          })),
        ),
      ],
    );
  }
}

/** Writes a computed pod: merges, incidents, links, outcomes. Call inside a transaction. */
export async function writePod(db: Queryable, pod: ComputedPod, extraOutcomes: readonly OutcomeRow[] = []): Promise<void> {
  // Links of every detection in the window are rewritten from the plan.
  await db.query('DELETE FROM incident_detections WHERE detection_id = ANY($1::uuid[])', [pod.windowIds]);
  for (const inc of pod.incidents) {
    await writeIncident(db, inc);
    await db.query(
      'INSERT INTO incident_detections (detection_id, incident_id) SELECT unnest($1::uuid[]), $2',
      [inc.linkedIds, inc.id],
    );
  }
  for (const inc of pod.incidents) {
    for (const m of inc.mergedIds) {
      await db.query(
        `UPDATE incidents SET merged_into = $2, status = 'closed', closed_at = coalesce(closed_at, now()),
                              detection_count = 0, previous_incident_id = NULL, updated_at = now()
          WHERE id = $1`,
        [m, inc.id],
      );
      await db.query('DELETE FROM incident_processes WHERE incident_id = $1', [m]);
      await db.query('DELETE FROM incident_risk_factors WHERE incident_id = $1', [m]);
    }
  }
  await writeOutcomes(db, [...pod.outcomes, ...extraOutcomes], true);
}

/** Closes every open incident whose pod has been silent longer than the quiet period. */
export async function sweepStatuses(db: Queryable, nowMs: number, quietMs: number): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE incidents SET status = 'closed', closed_at = now(), updated_at = now()
      WHERE status = 'open' AND merged_into IS NULL AND last_event_time < $1`,
    [iso(nowMs - quietMs)],
  );
  return rowCount ?? 0;
}
