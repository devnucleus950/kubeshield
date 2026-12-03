// The backfill job (section 12), every 30 seconds, safe to run in several
// workers at once (FOR UPDATE SKIP LOCKED: two workers never take the same rows).
//
// Late enrichment: events marked `missing` in the last 10 minutes are looked up
// again. When their pod is now known, the enrichment is filled in and their
// detections are rebuilt, because the privileged-workload and
// protected-namespace modifiers may now change the score. After 10 minutes an
// event stays `missing` for good.
//
// Missed detection: events the rule engine never ran on (detected_at null, for
// example after an engine error or while no rules were loaded) and that arrived
// more than a minute ago get detected now.
import type pg from 'pg';
import type { Logger } from 'pino';
import type { NormalizedEvent } from '@kubeshield/shared';
import { detect, type DetectionCtx } from './detect.js';
import { enrichBatch, type Enrichable } from './enrich.js';
import { buildDetectionInsert } from './store.js';

export interface BackfillOptions {
  pool: pg.Pool;
  logger: Logger;
  detection: DetectionCtx;
  /** Only `missing` events received this recently are retried (default 10 minutes). */
  lateWindowMs?: number;
  /** An undetected event must be at least this old before backfill takes it (default 1 minute). */
  detectAfterMs?: number;
  batchSize?: number;
}

export interface BackfillResult {
  lateChecked: number;
  lateEnriched: number;
  redetected: number;
  detections: number;
}

// Every column the rule engine can read, plus what is needed to look the pod up again.
const COLUMNS = `event_id, occurred_at, received_at, rule, priority, priority_rank, output, tags, hostname, namespace, pod,
  container_id, container_name, image, proc_name, proc_cmdline, proc_pid, proc_ppid, user_name, file_path, remote_ip,
  remote_port, raw, origin, pod_uid, workload_kind, workload_name, service_account, node_name, pod_labels,
  workload_privileged, enrichment_status, enriched_at`;

type Row = NormalizedEvent & {
  origin: 'runtime' | 'k8s-watch';
  pod_uid: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  service_account: string | null;
  node_name: string | null;
  pod_labels: Record<string, string> | null;
  workload_privileged: boolean | null;
  enrichment_status: 'enriched' | 'missing' | 'not_applicable';
  enriched_at: string | null;
};

function toEvent(row: Record<string, unknown>): Row {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  return { ...row, occurred_at: iso(row.occurred_at), received_at: iso(row.received_at), enriched_at: iso(row.enriched_at) } as Row;
}

async function insertDetections(client: pg.PoolClient, rows: Parameters<typeof buildDetectionInsert>[0]): Promise<number> {
  if (rows.length === 0) return 0;
  const { text, values } = buildDetectionInsert(rows);
  return (await client.query(text, values)).rowCount ?? 0;
}

async function inTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const swallow = (): void => undefined; // see store.ts: a dying connection must not crash the worker
  client.on('error', swallow);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    client.removeListener('error', swallow);
    client.release();
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.removeListener('error', swallow);
    client.release(err as Error);
    throw err;
  }
}

/** One pass of both jobs. Throws only on infrastructure errors (Postgres down). */
export async function runBackfill(opts: BackfillOptions): Promise<BackfillResult> {
  const result: BackfillResult = { lateChecked: 0, lateEnriched: 0, redetected: 0, detections: 0 };
  const ruleSet = opts.detection.rules.current();
  if (!ruleSet) return result; // nothing to detect with; the next pass tries again
  const limit = opts.batchSize ?? 200;
  const now = new Date();

  // 1. Late enrichment.
  await inTransaction(opts.pool, async (client) => {
    const { rows } = await client.query(
      `SELECT ${COLUMNS} FROM events
        WHERE enrichment_status = 'missing' AND received_at > $1
        ORDER BY received_at LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [new Date(now.getTime() - (opts.lateWindowMs ?? 10 * 60_000)), limit],
    );
    result.lateChecked = rows.length;
    if (rows.length === 0) return;
    const events = rows.map(toEvent);
    // The stored pod_uid of a missing event can only have come from a watcher event's ks.pod_uid.
    const items: Enrichable[] = events.map((e) => ({ event: e, origin: e.origin, podUid: e.pod_uid }));
    const enrichment = await enrichBatch(client, items, now);
    for (const [i, event] of events.entries()) {
      const found = enrichment[i]!;
      if (found.enrichment_status !== 'enriched') continue;
      const outcome = detect(ruleSet, event, found, opts.detection.protectedNamespaces, opts.logger, now);
      await client.query(
        `UPDATE events SET pod_uid = $2, workload_kind = $3, workload_name = $4, service_account = $5, node_name = $6,
                pod_labels = $7::jsonb, workload_privileged = $8, enrichment_status = 'enriched', enriched_at = $9,
                detected_at = $10
          WHERE event_id = $1`,
        [event.event_id, found.pod_uid, found.workload_kind, found.workload_name, found.service_account, found.node_name,
          JSON.stringify(found.pod_labels), found.workload_privileged, found.enriched_at, outcome.detectedAt],
      );
      // Rescore: the old detections were computed without the workload.
      await client.query('DELETE FROM detections WHERE event_id = $1', [event.event_id]);
      result.detections += await insertDetections(client, outcome.detections);
      result.lateEnriched += 1;
    }
  });

  // 2. Missed detection.
  await inTransaction(opts.pool, async (client) => {
    const { rows } = await client.query(
      `SELECT ${COLUMNS} FROM events
        WHERE detected_at IS NULL AND received_at < $1
        ORDER BY received_at LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [new Date(now.getTime() - (opts.detectAfterMs ?? 60_000)), limit],
    );
    for (const event of rows.map(toEvent)) {
      const outcome = detect(ruleSet, event, event, opts.detection.protectedNamespaces, opts.logger, now);
      if (!outcome.detectedAt) continue; // engine error: logged by detect(); stays null for the next pass
      result.detections += await insertDetections(client, outcome.detections);
      await client.query('UPDATE events SET detected_at = $2 WHERE event_id = $1', [event.event_id, outcome.detectedAt]);
      result.redetected += 1;
    }
  });

  if (result.lateEnriched > 0 || result.redetected > 0) {
    opts.logger.info(
      { late_checked: result.lateChecked, late_enriched: result.lateEnriched, redetected: result.redetected, detections: result.detections },
      'backfill',
    );
  }
  return result;
}

/** Runs runBackfill every intervalMs until stop(); a failed pass is logged and retried next time. */
export class BackfillJob {
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;

  constructor(
    private readonly opts: BackfillOptions,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    this.#timer = setInterval(() => {
      if (this.#running) return; // the previous pass is still going
      this.#running = runBackfill(this.opts)
        .catch((err: Error) => this.opts.logger.warn({ err: err.message }, 'backfill pass failed; will retry'))
        .finally(() => (this.#running = null));
    }, this.intervalMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.#running;
  }
}
