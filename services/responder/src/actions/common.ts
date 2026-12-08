// Shared by isolate and undo: turning a failed call into the right outcome, and one
// dry-run call into a verdict line.
import { ClusterError, type Cluster } from '../cluster.js';
import { refusal } from '../plan.js';
import type { ActionContext, CallRecord, ExecuteOutcome, Refusal } from '../types.js';

export interface DryRunLine {
  verb: string;
  resource: CallRecord['resource'];
  name: string;
  ok: boolean;
  status: number | null;
  message: string;
}

export function cluster(ctx: ActionContext): Cluster {
  if (!ctx.cluster) throw new Error('this action needs the cluster');
  return ctx.cluster;
}

/** Unknown rather than refused: no answer, a server error, or an expired token. */
export function unknownOutcome(err: unknown): boolean {
  return err instanceof ClusterError && (err.transient || err.status === 401);
}

/** A definite "no" from the cluster, in words for the user. Anything else is rethrown. */
export function refusedByCluster(err: unknown): Refusal {
  if (err instanceof ClusterError) return refusal('dry_run_refused', err.message);
  throw err;
}

export async function dryRun(
  ctx: ActionContext,
  meta: { verb: string; resource: CallRecord['resource']; name: string },
  fn: () => Promise<void>,
): Promise<DryRunLine> {
  try {
    await ctx.call({ ...meta, dryRun: true }, fn);
    return { ...meta, ok: true, status: meta.verb === 'create' ? 201 : 200, message: 'the cluster would accept this' };
  } catch (err) {
    if (!(err instanceof ClusterError) || unknownOutcome(err)) throw err;
    return { ...meta, ok: false, status: err.status, message: err.message };
  }
}

export function failed(code: string, message: string, extra: Record<string, unknown> = {}): ExecuteOutcome {
  return { status: 'failed', result: { ...extra, code, message: message.slice(0, 500) } };
}

export const approverNotValid = () => failed('approver_not_valid', 'The approver is no longer an active admin');
