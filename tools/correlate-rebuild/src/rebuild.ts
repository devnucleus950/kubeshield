// Recomputes every incident from the detections, with no stored state, using the
// correlator's own loading, computing and writing code (so "rebuild" and "live" can
// only differ if the live data really differs).
//
// Dry run: the rebuilt rows are written into TEMPORARY copies of the five Phase 3
// tables (same columns, constraints and indexes), compared in SQL with the real
// ones, and the transaction is rolled back. Nothing real is written.
// Apply: the real tables are emptied and refilled in ONE transaction, while holding
// the correlator's advisory lock.
//
// "Same incident" = the same set of linked detection ids. Compared: every column of
// incidents except the ones that record history rather than evidence (id,
// created_at, updated_at, closed_at, reopen_count, merged_into), plus the previous
// incident (by its first detection id), the risk lines and the process tree rows.
// Merged incidents are tombstones (no links); a rebuild drops them and they are
// counted, not compared.
import type pg from 'pg';
import { classify, type GroupConfig, type ScoringConfig } from '@kubeshield/correlation';
import {
  computePod,
  fetchAllDetections,
  loadPosture,
  loadWindow,
  writeOutcomes,
  writePod,
  type OutcomeRow,
  type Queryable,
} from '@kubeshield/correlator';

export interface RebuildContext {
  config: GroupConfig;
  scoring: ScoringConfig;
  ruleNames: ReadonlyMap<string, string>;
  nowMs: number;
}

export interface WriteStats {
  pods: number;
  incidents: number;
  outcomes: number;
  /** Detections still waiting for Phase 2 enrichment: no outcome yet, the live correlator decides them later. */
  waiting: number;
}

const PHASE3_TABLES = ['incidents', 'incident_detections', 'incident_processes', 'incident_risk_factors', 'detection_outcomes'] as const;

/**
 * Computes everything from scratch and writes it into the tables the connection's
 * search_path resolves (the real ones on apply, the temporary copies on a dry run).
 * The tables must be empty. Call inside a transaction.
 */
export async function writeRebuild(db: Queryable, ctx: RebuildContext): Promise<WriteStats> {
  const stats: WriteStats = { pods: 0, incidents: 0, outcomes: 0, waiting: 0 };
  const skips: OutcomeRow[] = [];
  const pods = new Set<string>();
  for (const d of await fetchAllDetections(db)) {
    const c = classify(d, d.enrichment, ctx.nowMs - d.createdAtMs, ctx.config);
    if (c.kind === 'wait') stats.waiting++;
    else if (c.kind === 'skip') skips.push({ detectionId: d.detectionId, outcome: c.outcome, incidentId: null });
    else pods.add(d.podUid!);
  }
  for (const podUid of [...pods].sort()) {
    const window = await loadWindow(db, podUid, null);
    const posture = await loadPosture(db, podUid);
    const computed = computePod({ window, stored: [], prior: [], posture }, ctx);
    await writePod(db, computed);
    stats.pods++;
    stats.incidents += computed.incidents.length;
    stats.outcomes += computed.outcomes.length;
  }
  await writeOutcomes(db, skips, true);
  stats.outcomes += skips.length;
  return stats;
}

// ------------------------------------------------------------- comparing --

type Schema = 'public' | 'pg_temp';

/** One canonical JSON document per non-merged incident, keyed by its sorted link set. */
function incidentDocsSql(s: Schema): string {
  return `
    SELECT coalesce((SELECT string_agg(l.detection_id::text, ',' ORDER BY l.detection_id::text)
                       FROM ${s}.incident_detections l WHERE l.incident_id = i.id), '') AS links,
           i.first_detection_id::text AS first_detection_id,
           (to_jsonb(i) - ARRAY['id', 'created_at', 'updated_at', 'closed_at', 'reopen_count', 'merged_into', 'previous_incident_id']
             || jsonb_build_object(
                  'previous', (SELECT p.first_detection_id FROM ${s}.incidents p WHERE p.id = i.previous_incident_id),
                  'risk_factors', (SELECT coalesce(jsonb_agg(to_jsonb(f) - 'incident_id' ORDER BY f.position), '[]'::jsonb)
                                     FROM ${s}.incident_risk_factors f WHERE f.incident_id = i.id),
                  'processes', (SELECT coalesce(jsonb_agg(to_jsonb(n) - 'incident_id' ORDER BY n.node_id), '[]'::jsonb)
                                  FROM ${s}.incident_processes n WHERE n.incident_id = i.id))) AS doc
      FROM ${s}.incidents i
     WHERE i.merged_into IS NULL`;
}

interface DocRow {
  links: string;
  first_detection_id: string;
  doc: Record<string, unknown>;
}

export interface IncidentDiff {
  firstDetectionId: string;
  fields: string[];
}

export interface Report {
  live: { incidents: number; merged: number; outcomes: number; pending: number; errors: number };
  rebuilt: WriteStats;
  same: number;
  differing: IncidentDiff[];
  /** Live incidents with no rebuilt incident of the same link set (first detection ids). */
  onlyLive: string[];
  onlyRebuilt: string[];
  outcomeDiffs: number;
  outcomeSamples: { detectionId: string; live: string | null; rebuilt: string | null }[];
}

export const differences = (r: Report) => r.differing.length + r.onlyLive.length + r.onlyRebuilt.length + r.outcomeDiffs;

const stable = (v: unknown): string =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(stable).join(',')}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;

async function compare(db: Queryable, rebuilt: WriteStats): Promise<Report> {
  const live = (await db.query<DocRow>(incidentDocsSql('public'))).rows;
  const next = (await db.query<DocRow>(incidentDocsSql('pg_temp'))).rows;
  const byLinks = new Map(next.map((r) => [r.links, r]));
  const report: Report = {
    live: { incidents: live.length, merged: 0, outcomes: 0, pending: 0, errors: 0 },
    rebuilt,
    same: 0,
    differing: [],
    onlyLive: [],
    onlyRebuilt: [],
    outcomeDiffs: 0,
    outcomeSamples: [],
  };
  for (const l of live) {
    const r = byLinks.get(l.links);
    if (!r) {
      report.onlyLive.push(l.first_detection_id);
      continue;
    }
    byLinks.delete(l.links);
    const keys = [...new Set([...Object.keys(l.doc), ...Object.keys(r.doc)])].sort();
    const fields = keys.filter((k) => stable(l.doc[k]) !== stable(r.doc[k]));
    if (fields.length === 0) report.same++;
    else report.differing.push({ firstDetectionId: l.first_detection_id, fields });
  }
  report.onlyRebuilt = [...byLinks.values()].map((r) => r.first_detection_id);

  const { rows: counts } = await db.query<{ merged: number; outcomes: number; errors: number; pending: number }>(
    `SELECT (SELECT count(*)::int FROM public.incidents WHERE merged_into IS NOT NULL) AS merged,
            (SELECT count(*)::int FROM public.detection_outcomes) AS outcomes,
            (SELECT count(*)::int FROM public.detection_outcomes WHERE outcome = 'skipped_error') AS errors,
            (SELECT count(*)::int FROM pg_temp.detection_outcomes t
              WHERE NOT EXISTS (SELECT 1 FROM public.detection_outcomes o WHERE o.detection_id = t.detection_id)) AS pending`,
  );
  Object.assign(report.live, counts[0]);

  // An outcome is the same when the outcome and its incident (by first detection id) are.
  const { rows: od } = await db.query<{ detection_id: string; live: string | null; rebuilt: string | null }>(
    `WITH a AS (SELECT o.detection_id, o.outcome || coalesce(':' || i.first_detection_id::text, '') AS v
                  FROM public.detection_outcomes o LEFT JOIN public.incidents i ON i.id = o.incident_id),
          b AS (SELECT o.detection_id, o.outcome || coalesce(':' || i.first_detection_id::text, '') AS v
                  FROM pg_temp.detection_outcomes o LEFT JOIN pg_temp.incidents i ON i.id = o.incident_id)
     SELECT coalesce(a.detection_id, b.detection_id)::text AS detection_id, a.v AS live, b.v AS rebuilt
       FROM a FULL JOIN b ON a.detection_id = b.detection_id
      WHERE a.v IS DISTINCT FROM b.v
      ORDER BY 1`,
  );
  report.outcomeDiffs = od.length;
  report.outcomeSamples = od.slice(0, 10).map((r) => ({ detectionId: r.detection_id, live: r.live, rebuilt: r.rebuilt }));
  return report;
}

/** Empty temporary copies of the Phase 3 tables that shadow the real ones for this transaction. */
async function createShadowTables(db: Queryable): Promise<void> {
  for (const t of PHASE3_TABLES) {
    await db.query(`CREATE TEMPORARY TABLE ${t} (LIKE public.${t} INCLUDING ALL) ON COMMIT DROP`);
  }
  await db.query('SET LOCAL search_path = pg_temp, public');
}

/** Dry run: computes the rebuild into temporary tables, compares, rolls back. Writes nothing. */
export async function dryRun(pool: pg.Pool, ctx: RebuildContext): Promise<Report> {
  const client = await pool.connect();
  try {
    // One consistent snapshot of the evidence and the live result.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await createShadowTables(client);
    const stats = await writeRebuild(client, ctx);
    return await compare(client, stats);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/**
 * Apply: empties the Phase 3 tables and refills them, in one transaction. The caller
 * must hold the correlator lock (so no correlator is writing at the same time).
 */
export async function apply(pool: pg.Pool, ctx: RebuildContext): Promise<WriteStats & { deletedIncidents: number; deletedOutcomes: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const o = await client.query('DELETE FROM public.detection_outcomes');
    // Links, process rows and risk lines go with their incident (ON DELETE CASCADE).
    const i = await client.query('DELETE FROM public.incidents');
    const stats = await writeRebuild(client, ctx);
    await client.query('COMMIT');
    return { ...stats, deletedIncidents: i.rowCount ?? 0, deletedOutcomes: o.rowCount ?? 0 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** True if some session (a running correlator, or another rebuild) holds the correlator lock. */
export async function lockHeldElsewhere(db: Queryable, lockId: number): Promise<boolean> {
  const { rows } = await db.query<{ held: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                     WHERE l.locktype = 'advisory' AND l.granted AND d.datname = current_database()
                       AND l.classid = 0 AND l.objid = $1 AND l.objsubid = 1) AS held`,
    [lockId],
  );
  return rows[0]?.held === true;
}

export function formatReport(r: Report): string {
  const lines = [
    `live:    ${r.live.incidents} incidents (+${r.live.merged} merged tombstones), ${r.live.outcomes} outcomes`,
    `rebuild: ${r.rebuilt.incidents} incidents over ${r.rebuilt.pods} pods, ${r.rebuilt.outcomes} outcomes` +
      (r.rebuilt.waiting > 0 ? `, ${r.rebuilt.waiting} detections still waiting for enrichment (left for the correlator)` : ''),
    `same:    ${r.same} incidents identical row for row`,
  ];
  for (const d of r.differing.slice(0, 20)) lines.push(`DIFFERS  incident with first detection ${d.firstDetectionId}: ${d.fields.join(', ')}`);
  if (r.differing.length > 20) lines.push(`         ... and ${r.differing.length - 20} more differing incidents`);
  for (const id of r.onlyLive.slice(0, 20)) lines.push(`ONLY LIVE     incident with first detection ${id} (a rebuild would not recreate it with the same links)`);
  for (const id of r.onlyRebuilt.slice(0, 20)) lines.push(`ONLY REBUILD  incident with first detection ${id}`);
  if (r.outcomeDiffs > 0) {
    lines.push(`outcomes differing: ${r.outcomeDiffs}`);
    for (const s of r.outcomeSamples) lines.push(`  ${s.detectionId}: live ${s.live ?? '(none)'} -> rebuild ${s.rebuilt ?? '(none)'}`);
  }
  if (r.live.pending > 0) lines.push(`note: ${r.live.pending} detections have no outcome yet (the correlator has not reached them); they show up as differences until it does`);
  if (r.live.errors > 0) lines.push(`note: ${r.live.errors} detections are recorded skipped_error; a rebuild retries them`);
  lines.push(differences(r) === 0 ? 'RESULT: zero differences' : `RESULT: ${differences(r)} differences`);
  return lines.join('\n');
}
