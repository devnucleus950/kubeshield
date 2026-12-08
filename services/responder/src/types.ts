// The shapes shared by the loop and the three actions.
import type { Logger } from 'pino';
import type { ResponseKind } from '@kubeshield/shared';
import type { Cluster } from './cluster.js';

export interface ResponseRow {
  id: string;
  kind: ResponseKind;
  undo_of: string | null;
  incident_id: string;
  target_namespace: string;
  target_pod: string;
  target_uid: string | null;
  status: string;
  requested_by: string;
  decided_by: string | null;
  plan: unknown;
  inverse: unknown;
  /** claimed_at as the database prints it: proves the claim is still ours. */
  claim: string;
}

/** The row moved on (cancelled, expired) or another responder took it over. */
export class LostClaim extends Error {
  constructor() {
    super('lost the claim on this request');
    this.name = 'LostClaim';
  }
}

export interface Refusal {
  code: string;
  message: string;
}

export type PlanOutcome =
  | { ok: true; plan: unknown; dryRun: unknown; targetUid?: string }
  | { ok: false; error: Refusal; dryRun?: unknown }
  /** The cluster could not be asked: leave the request in planning and try later. */
  | { ok: 'retry'; why: string };

export type ExecuteOutcome =
  | { status: 'done' | 'simulated'; result: Record<string, unknown>; inverse?: unknown }
  | { status: 'failed'; result: Record<string, unknown> & Refusal }
  /** The state of the cluster is unknown: stay in executing and be resumed later. */
  | { status: 'retry'; why: string };

export interface CallRecord {
  verb: string;
  resource: 'pods' | 'networkpolicies';
  namespace: string;
  name: string;
  dry_run: boolean;
  status: number | null;
  message: string;
}

export interface ActionContext {
  /** Null only for actions that never touch the cluster. */
  cluster: Cluster | null;
  namespaces: readonly string[];
  /** RESPONSE_EXECUTE. */
  execute: boolean;
  logger: Logger;
  /** The isolate request behind an undo. */
  original: ResponseRow | null;
  /**
   * Runs one Kubernetes call: retried once on no answer or 5xx, never on 4xx, and every
   * attempt written to the audit as a k8s_call row.
   */
  call<T>(meta: Pick<CallRecord, 'verb' | 'resource' | 'name'> & { dryRun?: boolean }, fn: () => Promise<T>): Promise<T>;
  calls: CallRecord[];
  /** Is the approver still an active admin, and not the requester? */
  approverStillValid(): Promise<boolean>;
  /** Test hook (NODE_ENV=test only): die here, as if the process had crashed. */
  crashPoint(point: 'policy'): void;
}

export interface Action {
  needsCluster: boolean;
  plan(ctx: ActionContext, request: ResponseRow): Promise<PlanOutcome>;
  execute(ctx: ActionContext, request: ResponseRow, run: { resumed: boolean }): Promise<ExecuteOutcome>;
  /** What would undo it, stored with the result; null if it cannot be undone. */
  inverse(request: ResponseRow): unknown;
}
