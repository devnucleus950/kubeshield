// One tick: expire what is too old, resume what was left in executing, execute what was
// approved, plan what is new. One request at a time. Several responders may run: each row
// is claimed with SKIP LOCKED and a lease, so no row is worked on twice at once.
import type { Logger } from 'pino';
import type { ResponseKind } from '@kubeshield/shared';
import { ACTIONS } from './actions/index.js';
import { ClusterError, type Cluster } from './cluster.js';
import type { ResponderDb } from './db.js';
import type { ClusterGate } from './self-check.js';
import { clean } from './text.js';
import { LostClaim, type Action, type ActionContext, type CallRecord, type ResponseRow } from './types.js';

export interface LoopDeps {
  db: ResponderDb;
  gate: Pick<ClusterGate, 'ready' | 'report'>;
  namespaces: readonly string[];
  execute: boolean;
  logger: Logger;
  actions?: Partial<Record<ResponseKind, Action>>;
  crashAfter?: string;
  /** How the test hook kills the process. */
  crash?: () => never;
}

/** At most this many requests of each stage in one tick, so a tick stays short. */
const PER_TICK = 20;

export class ResponderLoop {
  private stopping = false;
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly actions: Partial<Record<ResponseKind, Action>>;

  constructor(private readonly d: LoopDeps) {
    this.actions = d.actions ?? ACTIONS;
  }

  async tick(): Promise<void> {
    const expired = await this.d.db.expire();
    for (const id of expired) this.d.logger.info({ request_id: id }, 'request expired');

    const cluster = await this.d.gate.ready();
    // Without a verified cluster identity only actions that never touch the cluster run.
    const kinds = (Object.keys(this.actions) as ResponseKind[]).filter((k) => cluster || !this.actions[k]!.needsCluster);
    if (kinds.length === 0) return;

    await this.each((skip) => this.d.db.claimStale(kinds, skip), (row) => this.runExecution(row, cluster, true));
    await this.each((skip) => this.d.db.claimApproved(kinds, skip), (row) => this.runExecution(row, cluster, false));
    await this.each((skip) => this.d.db.claimPlanning(kinds, skip), (row) => this.runPlanning(row, cluster));
  }

  private async each(claim: (skip: string[]) => Promise<ResponseRow | null>, work: (row: ResponseRow) => Promise<void>): Promise<void> {
    const seen: string[] = [];
    while (!this.stopping && seen.length < PER_TICK) {
      const row = await claim(seen);
      if (!row) return;
      seen.push(row.id);
      try {
        await work(row);
      } catch (err) {
        if (err instanceof LostClaim) {
          this.d.logger.info({ request_id: row.id }, 'the request moved on while it was being processed');
          continue;
        }
        // The row keeps its lease and is picked up again once it goes stale.
        this.d.logger.error({ request_id: row.id, error: (err as Error).name, code: (err as { code?: unknown }).code }, 'request could not be processed; it will be retried');
        if (err instanceof ClusterError) this.d.gate.report(err);
      }
    }
  }

  private async context(row: ResponseRow, cluster: Cluster | null): Promise<ActionContext> {
    const { db, logger } = this.d;
    const calls: CallRecord[] = [];
    const record = async (c: CallRecord) => {
      calls.push(c);
      await db.recordCall(row.id, c);
    };
    return {
      cluster,
      namespaces: this.d.namespaces,
      execute: this.d.execute,
      logger,
      original: row.undo_of ? await db.request(row.undo_of) : null,
      calls,
      approverStillValid: () => db.approverStillValid(row),
      crashPoint: (point) => {
        if (this.d.crashAfter === point) {
          logger.fatal({ request_id: row.id }, 'TEST HOOK: crashing now');
          (this.d.crash ?? (() => process.exit(137)))();
        }
      },
      call: async (meta, fn) => {
        const base = { verb: meta.verb, resource: meta.resource, namespace: row.target_namespace, name: meta.name, dry_run: meta.dryRun === true };
        for (let attempt = 1; ; attempt++) {
          if (!(await db.renew(row))) throw new LostClaim();
          try {
            const out = await fn();
            const missing = out === null;
            await record({ ...base, status: missing ? 404 : meta.verb === 'create' ? 201 : 200, message: missing ? 'not found' : 'ok' });
            return out;
          } catch (err) {
            if (!(err instanceof ClusterError)) throw err;
            await record({ ...base, status: err.status, message: clean(err.message) });
            if (err.status === 401) this.d.gate.report(err);
            if (!err.transient || attempt >= 2) throw err;
          }
        }
      },
    };
  }

  private async runPlanning(row: ResponseRow, cluster: Cluster | null): Promise<void> {
    const action = this.actions[row.kind]!;
    const outcome = await action.plan(await this.context(row, cluster), row);
    if (outcome.ok === 'retry') {
      await this.d.db.release(row);
      this.d.logger.warn({ request_id: row.id, why: outcome.why }, 'planning postponed');
      return;
    }
    const stored = outcome.ok ? await this.d.db.planned(row, outcome) : await this.d.db.invalid(row, outcome.error, outcome.dryRun);
    this.d.logger.info(
      { request_id: row.id, kind: row.kind, outcome: !stored ? 'moved on meanwhile' : outcome.ok ? 'awaiting_approval' : `invalid: ${outcome.error.code}` },
      'planned',
    );
  }

  private async runExecution(row: ResponseRow, cluster: Cluster | null, resumed: boolean): Promise<void> {
    const action = this.actions[row.kind]!;
    if (resumed) this.d.logger.warn({ request_id: row.id }, 'resuming a request left in executing');
    const ctx = await this.context(row, cluster);
    const outcome = await action.execute(ctx, row, { resumed });
    if (outcome.status === 'retry') {
      this.d.logger.error({ request_id: row.id, why: outcome.why }, 'execution unfinished; it will be resumed');
      return;
    }
    const result = { ...outcome.result, calls: ctx.calls, resumed };
    const inverse = outcome.status === 'done' ? (outcome.inverse ?? action.inverse(row)) : null;
    const stored = await this.d.db.finish(row, outcome.status, result, inverse);
    this.d.logger.info({ request_id: row.id, kind: row.kind, outcome: stored ? outcome.status : 'moved on meanwhile' }, 'executed');
  }

  start(pollMs: number): void {
    const next = (delay: number) => {
      if (this.stopping) return;
      this.timer = setTimeout(() => {
        this.running = this.tick()
          .catch((err: Error & { code?: unknown }) => this.d.logger.error({ error: err.name, code: err.code }, 'responder tick failed; retrying'))
          .finally(() => {
            this.running = null;
            next(pollMs);
          });
      }, delay);
    };
    next(0);
  }

  /** Stops claiming; waits for the request in hand (at most `waitMs`). */
  async stop(waitMs = 20_000): Promise<boolean> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (!this.running) return true;
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      this.running.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      }),
    ]);
    clearTimeout(timer);
    return finished;
  }
}
