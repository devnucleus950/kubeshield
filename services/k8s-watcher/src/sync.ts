// Turns informer callbacks into database writes, one at a time and in order.
// A Postgres outage pauses the queue (with backoff) instead of losing changes.
import type { V1Pod } from '@kubernetes/client-node';
import type pg from 'pg';
import type { Logger } from 'pino';
import { extractPod, podRef, type ExtractedPod } from './extract.js';
import { resolveOwner, type Owner, type ReplicaSetLookup } from './owner.js';
import { markDeleted, reconcile, upsertPod } from './store.js';

export interface SyncOptions {
  pool: pg.Pool;
  logger: Logger;
  lookupReplicaSet: ReplicaSetLookup;
  /** Called after a pod is stored (step 7 runs the configuration checks here). */
  afterUpsert?: (pod: ExtractedPod, owner: Owner) => Promise<void>;
  backoff?: { minMs: number; maxMs: number };
  ownerRetryDelayMs?: number;
}

// Bad data (SQLSTATE class 22/23) will never succeed on retry; anything else
// (connection refused, Postgres restarting) is worth waiting for.
function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

export class WorkloadSync {
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #stopping = false;
  stats = { upserts: 0, deletes: 0 };

  constructor(private readonly opts: SyncOptions) {}

  get pending(): number {
    return this.#pending;
  }

  podChanged(raw: V1Pod): void {
    const pod = extractPod(raw);
    if (!pod) return;
    this.#enqueue('upsert', podRef(pod), async () => {
      const owner = await resolveOwner(pod, this.opts.lookupReplicaSet, { retryDelayMs: this.opts.ownerRetryDelayMs });
      await upsertPod(this.opts.pool, pod, owner);
      this.stats.upserts += 1;
      await this.opts.afterUpsert?.(pod, owner);
    });
  }

  podDeleted(raw: V1Pod): void {
    const uid = raw.metadata?.uid;
    if (!uid) return;
    const ref = { pod_uid: uid, pod: raw.metadata?.name, namespace: raw.metadata?.namespace };
    this.#enqueue('delete', ref, async () => {
      if (await markDeleted(this.opts.pool, uid)) {
        this.stats.deletes += 1;
        this.opts.logger.info(ref, 'pod deleted; workload kept with deleted_at');
      }
    });
  }

  /** Marks pods deleted while the watcher was off. Runs after everything queued before it. */
  reconcile(liveUids: readonly string[]): Promise<string[]> {
    return new Promise((resolve) => {
      let marked: string[] = [];
      this.#enqueue('reconcile', {}, async () => {
        marked = await reconcile(this.opts.pool, liveUids);
      });
      void this.#queue.then(() => resolve(marked));
    });
  }

  /** Waits for queued writes, at most timeoutMs. Returns true if everything was written. */
  async drain(timeoutMs: number): Promise<boolean> {
    this.#stopping = true;
    const done = this.#queue.then(() => true);
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs).unref());
    return Promise.race([done, timeout]);
  }

  #enqueue(what: string, ref: Record<string, unknown>, task: () => Promise<void>): void {
    this.#pending += 1;
    this.#queue = this.#queue.then(async () => {
      const { minMs, maxMs } = this.opts.backoff ?? { minMs: 500, maxMs: 30_000 };
      for (let attempt = 1; ; attempt++) {
        try {
          await task();
          break;
        } catch (err) {
          const message = (err as Error).message;
          if (isDataError(err)) {
            this.opts.logger.error({ ...ref, what, err: message }, 'database rejected a workload write; skipped');
            break;
          }
          if (this.#stopping) {
            this.opts.logger.warn({ ...ref, what, err: message }, 'shutting down; workload write not retried');
            break;
          }
          const delay = Math.min(minMs * 2 ** (attempt - 1), maxMs);
          this.opts.logger.warn({ ...ref, what, attempt, retry_in_ms: delay, err: message }, 'workload write failed; will retry');
          await new Promise((r) => setTimeout(r, delay));
        }
      }
      this.#pending -= 1;
    });
  }
}
