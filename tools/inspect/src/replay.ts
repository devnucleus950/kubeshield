// Replay (section 13.3): re-evaluate stored events with the CURRENT rules and
// suppressions, using the enrichment already stored on each event (workloads
// are not looked up again), and compare with the detections stored now.
//
// computeReplay only reads. applyReplay writes the difference to `detections`
// in one transaction and never touches `events`.
// Suppressions are checked against the current clock, so replaying after a
// suppression expired produces unsuppressed detections. That is intended.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { evaluate, type DetectionDraft, type EventInput, type RuleSet } from '@kubeshield/detection';

export interface ReplayOptions {
  since?: Date; // only events received at or after this
  rule?: string; // only this rule's detections
  now?: Date;
  protectedNamespaces: ReadonlySet<string>;
  pageSize?: number;
}

export interface StoredDetection {
  detection_id: string;
  event_id: string;
  rule_id: string;
  rule_version: number;
  score_final: number;
  severity: string;
  suppressed: boolean;
  suppression_id: string | null;
}

export interface Change {
  event_id: string;
  rule_id: string;
  kind: 'added' | 'removed' | 'changed';
  before: StoredDetection | null;
  after: (DetectionDraft & { event_id: string }) | null;
}

export interface ReplayResult {
  eventsScanned: number;
  errors: { event_id: string; message: string }[];
  changes: Change[];
}

// Event columns the engine may read (the rest of the row is not needed).
const EVENT_COLUMNS = `event_id, received_at, rule, priority, priority_rank, output, tags, hostname, namespace, pod,
  container_id, container_name, image, proc_name, proc_cmdline, proc_pid, proc_ppid, user_name, file_path,
  remote_ip, remote_port, origin, pod_uid, workload_kind, workload_name, service_account, node_name,
  workload_privileged, enrichment_status`;

/** True when a stored detection and a fresh one differ in anything a person would care about. */
function differs(before: StoredDetection, after: DetectionDraft): boolean {
  return (
    before.score_final !== after.score_final ||
    before.severity !== after.severity ||
    before.suppressed !== after.suppressed ||
    before.suppression_id !== after.suppression_id ||
    before.rule_version !== after.rule_version
  );
}

/** Pure: compares stored detections of one event with freshly evaluated ones. */
export function diffEvent(eventId: string, stored: readonly StoredDetection[], fresh: readonly DetectionDraft[]): Change[] {
  const changes: Change[] = [];
  const freshByRule = new Map(fresh.map((d) => [d.rule_id, d]));
  for (const before of stored) {
    const after = freshByRule.get(before.rule_id);
    if (!after) changes.push({ event_id: eventId, rule_id: before.rule_id, kind: 'removed', before, after: null });
    else if (differs(before, after)) changes.push({ event_id: eventId, rule_id: before.rule_id, kind: 'changed', before, after: { ...after, event_id: eventId } });
  }
  const storedRules = new Set(stored.map((d) => d.rule_id));
  for (const after of fresh) {
    if (!storedRules.has(after.rule_id)) changes.push({ event_id: eventId, rule_id: after.rule_id, kind: 'added', before: null, after: { ...after, event_id: eventId } });
  }
  return changes;
}

export async function computeReplay(pool: pg.Pool, ruleSet: RuleSet, opts: ReplayOptions): Promise<ReplayResult> {
  const now = opts.now ?? new Date();
  const pageSize = opts.pageSize ?? 1000;
  const result: ReplayResult = { eventsScanned: 0, errors: [], changes: [] };
  let after: { received_at: Date; event_id: string } | null = null;

  // Page through events in a stable order so any number of events fits in memory.
  for (;;) {
    const values: unknown[] = [opts.since ?? new Date(0), pageSize];
    let keyset = '';
    if (after) {
      values.push(after.received_at, after.event_id);
      keyset = 'AND (received_at, event_id) > ($3, $4)';
    }
    const { rows: events } = await pool.query<Record<string, unknown> & { event_id: string; received_at: Date }>(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE received_at >= $1 ${keyset} ORDER BY received_at, event_id LIMIT $2`,
      values,
    );
    if (events.length === 0) break;

    const ids = events.map((e) => e.event_id);
    const { rows: stored } = await pool.query<StoredDetection>(
      `SELECT detection_id, event_id, rule_id, rule_version, score_final, severity, suppressed, suppression_id
         FROM detections WHERE event_id = ANY($1::uuid[]) ${opts.rule ? 'AND rule_id = $2' : ''}`,
      opts.rule ? [ids, opts.rule] : [ids],
    );
    const storedByEvent = new Map<string, StoredDetection[]>();
    for (const d of stored) storedByEvent.set(d.event_id, [...(storedByEvent.get(d.event_id) ?? []), d]);

    for (const row of events) {
      result.eventsScanned += 1;
      let fresh: DetectionDraft[];
      try {
        fresh = evaluate(ruleSet, row as unknown as EventInput, { now, protectedNamespaces: opts.protectedNamespaces });
      } catch (err) {
        result.errors.push({ event_id: row.event_id, message: (err as Error).message });
        continue; // an engine error never changes what is stored
      }
      if (opts.rule) fresh = fresh.filter((d) => d.rule_id === opts.rule);
      result.changes.push(...diffEvent(row.event_id, storedByEvent.get(row.event_id) ?? [], fresh));
    }
    const last = events.at(-1)!;
    after = { received_at: last.received_at, event_id: last.event_id };
    if (events.length < pageSize) break;
  }
  return result;
}

/** Writes the changes to `detections` only, in one transaction. */
export async function applyReplay(pool: pg.Pool, changes: readonly Change[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const c of changes) {
      if (c.kind === 'removed') {
        await client.query('DELETE FROM detections WHERE detection_id = $1', [c.before!.detection_id]);
        continue;
      }
      const d = c.after!;
      const fields = [d.rule_version, d.category, d.stage, d.technique, d.score_base, d.score_final, d.severity,
        JSON.stringify(d.score_breakdown), d.reason, d.suppressed, d.suppression_id];
      if (c.kind === 'changed') {
        await client.query(
          `UPDATE detections SET rule_version = $1, category = $2, stage = $3, technique = $4, score_base = $5,
                  score_final = $6, severity = $7, score_breakdown = $8::jsonb, reason = $9, suppressed = $10,
                  suppression_id = $11
            WHERE detection_id = $12`,
          [...fields, c.before!.detection_id],
        );
      } else {
        await client.query(
          `INSERT INTO detections (rule_version, category, stage, technique, score_base, score_final, severity,
                                   score_breakdown, reason, suppressed, suppression_id, detection_id, event_id, rule_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (event_id, rule_id) DO NOTHING`,
          [...fields, randomUUID(), d.event_id, d.rule_id],
        );
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** "30m", "1h", "7d" to a time that far back. */
export function parseSince(text: string, now = new Date()): Date {
  const m = /^(\d{1,6})([mhd])$/.exec(text);
  if (!m) throw new Error(`--since must look like 30m, 1h or 7d, got "${text}"`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
  return new Date(now.getTime() - Number(m[1]) * unit);
}
