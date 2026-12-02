// Sends configuration violations to the ingest API ONCE each (section 11).
//
// 1. Dedupe key: pod_uid|check_id|container_name.
// 2. Already in emitted_violations (or sent by this process)? Skip it.
// 3. Build a Falco-shaped event and POST it with the watcher key, up to 100 per request.
// 4. After a 202, record the key. On 503 or a network error, retry with backoff
//    (500 ms doubling to 30 s). On 400 or 403, log an error naming the check and
//    drop it: retrying cannot help.
//
// A crash after the 202 but before the key is recorded would report that
// violation again on restart. That is accepted: a duplicate config violation is
// harmless, a lost one is not.
import type pg from 'pg';
import type { Logger } from 'pino';
import { CHECKS, type Violation } from './checks.js';
import type { ExtractedPod } from './extract.js';
import type { Owner } from './owner.js';

export const BATCH_SIZE = 100;

export interface ViolationEvent {
  key: string;
  checkId: string;
  body: Record<string, unknown>;
}

export interface EmitterOptions {
  pool: pg.Pool;
  logger: Logger;
  ingestUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  backoff?: { minMs: number; maxMs: number };
}

export function dedupeKey(pod: Pick<ExtractedPod, 'uid'>, v: Pick<Violation, 'checkId' | 'container'>): string {
  return `${pod.uid}|${v.checkId}|${v.container?.name ?? ''}`;
}

/** The violation as a Falco-shaped event (section 8.6). Only safe, allowlisted facts go in. */
export function toEvent(pod: ExtractedPod, owner: Owner, v: Violation, now = new Date()): ViolationEvent {
  const check = CHECKS[v.checkId];
  const where = `${owner.kind}/${owner.name} in ${pod.namespace} (pod ${pod.name}${v.container ? `, container ${v.container.name}` : ''})`;
  const fields: Record<string, unknown> = {
    'k8s.ns.name': pod.namespace,
    'k8s.pod.name': pod.name,
    'ks.check_id': v.checkId,
    'ks.pod_uid': pod.uid,
  };
  if (v.container) {
    fields['container.name'] = v.container.name;
    fields['container.image.repository'] = v.container.image;
    if (v.container.containerId) fields['container.id'] = v.container.containerId.slice(0, 12);
  }
  return {
    key: dedupeKey(pod, v),
    checkId: v.checkId,
    body: {
      time: now.toISOString(),
      rule: `K8S Config: ${check.name}`,
      priority: check.priority,
      output: `${check.name}: ${v.detail}. ${where}`,
      ...(pod.nodeName ? { hostname: pod.nodeName } : {}),
      tags: ['k8s-config', ...(check.mitreTag ? [check.mitreTag] : [])],
      output_fields: fields,
    },
  };
}

const RETRYABLE = (status: number) => status === 503 || status === 502 || status === 504 || status === 429 || status === 408;

export class Emitter {
  #queue: ViolationEvent[] = [];
  /** Keys known to be sent (recorded, or sent by this process). */
  #done = new Set<string>();
  #queued = new Set<string>();
  #running: Promise<void> | null = null;
  #stopping = false;
  #delay: number;
  stats = { emitted: 0, skipped: 0, dropped: 0 };

  constructor(private readonly opts: EmitterOptions) {
    this.#delay = opts.backoff?.minMs ?? 500;
  }

  get pending(): number {
    return this.#queue.length;
  }

  /** Queues a pod's violations; anything already reported is skipped. */
  submit(pod: ExtractedPod, owner: Owner, violations: readonly Violation[]): void {
    for (const v of violations) {
      const event = toEvent(pod, owner, v);
      if (this.#done.has(event.key) || this.#queued.has(event.key)) continue;
      this.#queued.add(event.key);
      this.#queue.push(event);
    }
    this.#kick();
  }

  /** Resolves when everything queued so far has been handled, or after timeoutMs. */
  async flush(timeoutMs: number): Promise<boolean> {
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs).unref());
    const done = (async () => {
      while (this.#running) await this.#running;
      return this.#queue.length === 0;
    })();
    return Promise.race([done, timeout]);
  }

  stop(): void {
    this.#stopping = true;
  }

  #kick(): void {
    if (this.#running || this.#queue.length === 0) return;
    this.#running = this.#drain().finally(() => {
      this.#running = null;
      if (this.#queue.length > 0 && !this.#stopping) this.#kick();
    });
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0 && !this.#stopping) {
      const batch = this.#queue.slice(0, BATCH_SIZE);
      try {
        await this.#process(batch);
        this.#queue.splice(0, batch.length);
        for (const e of batch) this.#queued.delete(e.key);
        this.#delay = this.opts.backoff?.minMs ?? 500;
      } catch (err) {
        const wait = this.#delay;
        this.#delay = Math.min(this.#delay * 2, this.opts.backoff?.maxMs ?? 30_000);
        this.opts.logger.warn({ err: (err as Error).message, pending: this.#queue.length, retry_in_ms: wait }, 'could not send violations; will retry');
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  /** Throws for anything worth retrying (Postgres or ingest unavailable). */
  async #process(batch: ViolationEvent[]): Promise<void> {
    // Keys recorded by an earlier run of the watcher are skipped, not re-sent.
    const { rows } = await this.opts.pool.query<{ dedupe_key: string }>(
      'SELECT dedupe_key FROM emitted_violations WHERE dedupe_key = ANY($1::text[])',
      [batch.map((e) => e.key)],
    );
    const recorded = new Set(rows.map((r) => r.dedupe_key));
    for (const key of recorded) this.#done.add(key);
    this.stats.skipped += recorded.size;
    const toSend = batch.filter((e) => !recorded.has(e.key));
    if (toSend.length === 0) return;

    const res = await (this.opts.fetch ?? fetch)(new URL('/v1/events', this.opts.ingestUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.opts.apiKey },
      body: JSON.stringify(toSend.map((e) => e.body)),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 202) {
      const { event_ids: ids } = (await res.json()) as { event_ids: string[] };
      await this.opts.pool.query(
        `INSERT INTO emitted_violations (dedupe_key, event_id)
         SELECT * FROM unnest($1::text[], $2::uuid[]) ON CONFLICT (dedupe_key) DO NOTHING`,
        [toSend.map((e) => e.key), ids],
      );
      for (const e of toSend) this.#done.add(e.key);
      this.stats.emitted += toSend.length;
      this.opts.logger.info({ count: toSend.length, checks: [...new Set(toSend.map((e) => e.checkId))] }, 'violations reported');
      return;
    }
    if (RETRYABLE(res.status) || res.status >= 500) throw new Error(`ingest answered ${res.status}`);
    // 400, 401, 403, 413: the request itself is wrong; sending it again cannot help.
    const body = await res.text().catch(() => '');
    this.opts.logger.error(
      { status: res.status, checks: [...new Set(toSend.map((e) => e.checkId))], count: toSend.length, response: body.slice(0, 300) },
      'ingest rejected violation events; dropped',
    );
    this.stats.dropped += toSend.length;
    // Not re-sent on every pod update for the life of this process; a restart tries once more.
    for (const e of toSend) this.#done.add(e.key);
  }
}
