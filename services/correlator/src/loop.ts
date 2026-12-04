// The correlator loop. Each pass:
//  1. take up to CORRELATOR_BATCH_SIZE detections that have no outcome, oldest first;
//  2. record outcomes for the ones that cannot be grouped (posture, suppressed,
//     unenriched after the wait); leave the ones still waiting for enrichment;
//  3. for each touched pod, in ONE transaction: walk back to the start of the
//     session, load the pod's window, decide, materialize and write everything;
//  4. close incidents whose pod has been silent longer than the quiet period.
// A pod that fails does not stop the others. A detection whose pod fails
// CORRELATOR_MAX_ATTEMPTS times (counted in memory) is recorded skipped_error.
// Time comes from the injected clock; grouping itself only uses event times.
import type { Logger } from 'pino';
import type pg from 'pg';
import { classify, isGroupable, type GroupConfig, type ScoringConfig } from '@kubeshield/correlation';
import {
  computePod,
  fetchQueue,
  loadPosture,
  loadPrior,
  loadStored,
  loadWindow,
  sessionStart,
  sweepStatuses,
  writeOutcomes,
  writePod,
  type OutcomeRow,
  type QueuedDetection,
} from './store.js';

export interface LoopDeps {
  pool: pg.Pool;
  config: GroupConfig;
  batchSize: number;
  maxAttempts: number;
  scoring: () => ScoringConfig | null;
  ruleNames: () => ReadonlyMap<string, string> | null;
  clock: () => number;
  logger: Logger;
}

export interface PassStats {
  queued: number;
  skipped: number;
  waiting: number;
  pods: number;
  podsFailed: number;
  incidentsWritten: number;
  created: number;
  merged: number;
  reopened: number;
  errored: number;
  closed: number;
}

/** A short, data-free description of an error for detection_outcomes.note and logs. */
export function errorNote(err: unknown): string {
  const e = err as { name?: string; code?: string };
  return `${e?.name ?? 'Error'}${e?.code ? ` ${e.code}` : ''}`.slice(0, 200);
}

export class CorrelatorLoop {
  readonly attempts = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<unknown> | null = null;
  #stopped = true;

  constructor(private readonly deps: LoopDeps) {}

  async runPass(): Promise<PassStats> {
    const { pool, config, logger } = this.deps;
    const scoring = this.deps.scoring();
    const ruleNames = this.deps.ruleNames() ?? new Map<string, string>();
    if (!scoring) throw new Error('no valid scoring config loaded');
    const nowMs = this.deps.clock();
    const stats: PassStats = { queued: 0, skipped: 0, waiting: 0, pods: 0, podsFailed: 0, incidentsWritten: 0, created: 0, merged: 0, reopened: 0, errored: 0, closed: 0 };

    const queue = await fetchQueue(pool, this.deps.batchSize, nowMs - config.waitEnrichMs);
    stats.queued = queue.length;
    const skips: OutcomeRow[] = [];
    const byPod = new Map<string, QueuedDetection[]>();
    for (const d of queue) {
      const c = classify(d, d.enrichment, nowMs - d.createdAtMs, config);
      if (c.kind === 'wait') {
        stats.waiting++;
        continue;
      }
      // Posture findings on a known pod are written inside that pod's transaction,
      // because they can change the pod's incident scores.
      if (c.kind === 'skip' && !(c.outcome === 'skipped_posture' && d.podUid !== null)) {
        skips.push({ detectionId: d.detectionId, outcome: c.outcome, incidentId: null });
        continue;
      }
      const list = byPod.get(d.podUid!) ?? [];
      list.push(d);
      byPod.set(d.podUid!, list);
    }
    if (skips.length > 0) {
      await writeOutcomes(pool, skips, false);
      stats.skipped += skips.length;
    }

    const errors: OutcomeRow[] = [];
    for (const [podUid, fresh] of [...byPod].sort(([a], [b]) => (a < b ? -1 : 1))) {
      stats.pods++;
      try {
        const r = await this.processPod(podUid, fresh, scoring, ruleNames, nowMs);
        for (const d of fresh) this.attempts.delete(d.detectionId);
        stats.incidentsWritten += r.written;
        stats.created += r.created;
        stats.merged += r.merged;
        stats.reopened += r.reopened;
      } catch (err) {
        stats.podsFailed++;
        const note = errorNote(err);
        let exhausted = 0;
        for (const d of fresh) {
          const n = (this.attempts.get(d.detectionId) ?? 0) + 1;
          this.attempts.set(d.detectionId, n);
          if (n >= this.deps.maxAttempts) {
            errors.push({ detectionId: d.detectionId, outcome: 'skipped_error', incidentId: null, note });
            this.attempts.delete(d.detectionId);
            exhausted++;
          }
        }
        logger.warn({ pod_uid: podUid, detections: fresh.length, error: note }, 'processing a pod failed; will retry');
        if (exhausted > 0) {
          logger.error(
            { pod_uid: podUid, detections: exhausted, attempts: this.deps.maxAttempts, error: note },
            'GIVING UP on detections after repeated failures: recorded as skipped_error (see npm run inspect -- incidents --errors)',
          );
        }
      }
    }
    if (errors.length > 0) {
      await writeOutcomes(pool, errors, false);
      stats.errored = errors.length;
    }

    stats.closed = await sweepStatuses(pool, nowMs, config.quietMs);
    return stats;
  }

  private async processPod(podUid: string, fresh: QueuedDetection[], scoring: ScoringConfig, ruleNames: ReadonlyMap<string, string>, nowMs: number) {
    const { pool, config } = this.deps;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const earliest = Math.min(...fresh.map((d) => d.eventTimeMs));
      const start = await sessionStart(client, podUid, earliest, config.quietMs);
      // One client, one transaction: queries run one after another.
      const window = await loadWindow(client, podUid, start);
      const stored = await loadStored(client, podUid, start);
      const prior = await loadPrior(client, podUid, start);
      const posture = await loadPosture(client, podUid);
      const computed = computePod({ window, stored, prior, posture }, { config, scoring, ruleNames, nowMs });
      const postureOutcomes: OutcomeRow[] = fresh
        .filter((d) => d.kind === 'posture')
        .map((d) => ({ detectionId: d.detectionId, outcome: 'skipped_posture', incidentId: null }));
      // Fresh runtime detections that are not in any session cannot exist: the window contains them.
      const missing = fresh.filter((d) => isGroupable(d) && !computed.plan.outcomes.has(d.detectionId));
      if (missing.length > 0) throw new Error(`window lost ${missing.length} detection(s)`);
      await writePod(client, computed, postureOutcomes);
      if (computed.plan.orphaned.length > 0) {
        this.deps.logger.warn({ pod_uid: podUid, incidents: computed.plan.orphaned }, 'incidents whose detections no longer exist; run correlate:rebuild');
      }
      await client.query('COMMIT');
      return {
        written: computed.incidents.length,
        created: computed.incidents.filter((i) => i.isNew).length,
        merged: computed.incidents.reduce((s, i) => s + i.mergedIds.length, 0),
        reopened: computed.incidents.filter((i) => i.reopened).length,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Polls every `pollMs` until stop(). A failed pass is logged and retried next time. */
  start(pollMs: number, canRun: () => boolean = () => true): void {
    this.#stopped = false;
    const tick = async () => {
      if (this.#stopped) return;
      let backlog = false;
      if (canRun()) {
        const pass = this.runPass();
        this.#running = pass.catch(() => undefined);
        try {
          const s = await pass;
          if (s.queued > 0 || s.closed > 0) this.deps.logger.info(s, 'pass done');
          // A full batch means more is waiting: go again at once instead of after the poll interval.
          backlog = s.queued >= this.deps.batchSize && s.podsFailed === 0;
        } catch (err) {
          // Class and code only: a driver message can quote values.
          this.deps.logger.warn({ error: errorNote(err) }, 'pass failed; retrying next poll');
        }
        this.#running = null;
      }
      if (!this.#stopped) this.#timer = setTimeout(() => void tick(), backlog ? 0 : pollMs);
    };
    void tick();
  }

  /** Stops polling and waits for the current pass (its pod transactions) to finish. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#running;
  }
}
