// Writes a batch to Postgres in ONE transaction: the events (with their
// enrichment and detected_at), then the detections of the events that were
// actually inserted. A redelivered message inserts nothing, so it also creates
// no detections: they already exist from the first time.
import type pg from 'pg';
import type { NormalizedEvent } from '@kubeshield/shared';
import type { DetectionRow } from './detect.js';
import type { Enrichment } from './enrich.js';

export interface StoreItem {
  event: NormalizedEvent;
  enrichment: Enrichment;
  /** Null when the rule engine did not run on this event (the backfill job retries it). */
  detectedAt: string | null;
  detections: DetectionRow[];
}

const JSONB = new Set(['raw', 'pod_labels']);

// Column order here must match the values order in rowValues() below.
const COLUMNS = [
  'event_id', 'occurred_at', 'received_at', 'rule', 'priority', 'priority_rank', 'output', 'tags',
  'hostname', 'namespace', 'pod', 'container_id', 'container_name', 'image', 'proc_name',
  'proc_cmdline', 'proc_pid', 'proc_ppid', 'user_name', 'file_path', 'remote_ip', 'remote_port', 'raw',
  'origin', 'pod_uid', 'workload_kind', 'workload_name', 'service_account', 'node_name', 'pod_labels',
  'workload_privileged', 'enrichment_status', 'enriched_at', 'detected_at',
] as const;

function rowValues({ event: e, enrichment: n, detectedAt }: StoreItem): unknown[] {
  return [
    e.event_id, e.occurred_at, e.received_at, e.rule, e.priority, e.priority_rank, e.output, e.tags,
    e.hostname, e.namespace, e.pod, e.container_id, e.container_name, e.image, e.proc_name,
    e.proc_cmdline, e.proc_pid, e.proc_ppid, e.user_name, e.file_path, e.remote_ip, e.remote_port,
    JSON.stringify(e.raw), // sent as text, cast to jsonb in the SQL
    n.origin, n.pod_uid, n.workload_kind, n.workload_name, n.service_account, n.node_name,
    n.pod_labels === null ? null : JSON.stringify(n.pod_labels),
    n.workload_privileged, n.enrichment_status, n.enriched_at, detectedAt,
  ];
}

const DETECTION_COLUMNS = [
  'detection_id', 'event_id', 'rule_id', 'rule_version', 'category', 'stage', 'technique', 'score_base',
  'score_final', 'severity', 'score_breakdown', 'reason', 'suppressed', 'suppression_id',
] as const;

function detectionValues(d: DetectionRow): unknown[] {
  return [
    d.detection_id, d.event_id, d.rule_id, d.rule_version, d.category, d.stage, d.technique, d.score_base,
    d.score_final, d.severity, JSON.stringify(d.score_breakdown), d.reason, d.suppressed, d.suppression_id,
  ];
}

function placeholders(columns: readonly string[], rows: number, jsonb: ReadonlySet<string>): string {
  const width = columns.length;
  return Array.from({ length: rows }, (_, r) => {
    const marks = columns.map((col, c) => `$${r * width + c + 1}${jsonb.has(col) ? '::jsonb' : ''}`);
    return `(${marks.join(', ')})`;
  }).join(', ');
}

// One multi-row INSERT. ON CONFLICT DO NOTHING is what makes redelivery harmless,
// and RETURNING tells us which events were really new.
export function buildInsert(items: readonly StoreItem[]): { text: string; values: unknown[] } {
  return {
    text: `INSERT INTO events (${COLUMNS.join(', ')}) VALUES ${placeholders(COLUMNS, items.length, JSONB)}
           ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
    values: items.flatMap(rowValues),
  };
}

export function buildDetectionInsert(rows: readonly DetectionRow[]): { text: string; values: unknown[] } {
  return {
    text: `INSERT INTO detections (${DETECTION_COLUMNS.join(', ')})
           VALUES ${placeholders(DETECTION_COLUMNS, rows.length, new Set(['score_breakdown']))}
           ON CONFLICT (event_id, rule_id) DO NOTHING RETURNING suppressed`,
    values: rows.flatMap(detectionValues),
  };
}

// Keeps each statement well under Postgres's 65,535-parameter limit.
const DETECTIONS_PER_STATEMENT = 500;

// A "data error" is the database saying THIS row is bad (SQLSTATE class 22/23,
// for example a NUL character in text). Retrying will never help, unlike a
// connection error, which says nothing about the row.
export function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

interface TxResult {
  inserted: number;
  detections: number;
  suppressed: number;
}

async function insertTransaction(pool: pg.Pool, items: readonly StoreItem[]): Promise<TxResult> {
  const client = await pool.connect();
  // While a client is checked out, the pool does not listen to it. If Postgres
  // disappears mid-query, the client emits 'error' and, with no listener, Node
  // would crash the whole worker. The running query rejects with the same
  // failure and we handle that below, so this listener only has to exist.
  const swallow = (): void => undefined;
  client.on('error', swallow);
  try {
    await client.query('BEGIN');
    const { text, values } = buildInsert(items);
    const inserted = new Set((await client.query<{ event_id: string }>(text, values)).rows.map((r) => r.event_id));
    // Detections only for events that are new: a duplicate's detections already exist.
    const rows = items.filter((i) => inserted.has(i.event.event_id)).flatMap((i) => i.detections);
    let detections = 0;
    let suppressed = 0;
    for (let i = 0; i < rows.length; i += DETECTIONS_PER_STATEMENT) {
      const chunk = buildDetectionInsert(rows.slice(i, i + DETECTIONS_PER_STATEMENT));
      const result = await client.query<{ suppressed: boolean }>(chunk.text, chunk.values);
      detections += result.rows.length;
      suppressed += result.rows.filter((r) => r.suppressed).length;
    }
    await client.query('COMMIT');
    client.removeListener('error', swallow);
    client.release();
    return { inserted: inserted.size, detections, suppressed };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.removeListener('error', swallow);
    client.release(err as Error); // a failed connection is discarded, not reused
    throw err;
  }
}

export interface StoreResult {
  inserted: number;
  duplicates: number;
  detections: number;
  suppressed: number;
  rejected: { item: StoreItem; reason: string }[];
}

// Infrastructure errors (Postgres down, timeouts) are thrown to the caller,
// which backs off and retries. Only genuine bad-row errors are isolated.
export async function storeEvents(pool: pg.Pool, items: readonly StoreItem[]): Promise<StoreResult> {
  const empty: StoreResult = { inserted: 0, duplicates: 0, detections: 0, suppressed: 0, rejected: [] };
  if (items.length === 0) return empty;
  try {
    const r = await insertTransaction(pool, items);
    return { ...r, duplicates: items.length - r.inserted, rejected: [] };
  } catch (err) {
    if (!isDataError(err)) throw err;
    // One bad row spoiled the batch. Find it by inserting one at a time.
    const result = empty;
    for (const item of items) {
      try {
        const r = await insertTransaction(pool, [item]);
        result.inserted += r.inserted;
        result.duplicates += 1 - r.inserted;
        result.detections += r.detections;
        result.suppressed += r.suppressed;
      } catch (rowErr) {
        if (!isDataError(rowErr)) throw rowErr;
        result.rejected.push({ item, reason: `database rejected row: ${(rowErr as Error).message}` });
      }
    }
    return result;
  }
}
