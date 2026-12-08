// Undo an isolation: remove the label first (that ends it at once), then delete the
// policy. A new request with its own approval, planned, dry-run, re-checked and audited
// like the isolation. Work from an earlier attempt (or by hand) counts as done.
import { ClusterError, type PodInfo, type PolicyInfo } from '../cluster.js';
import { policyName, QUARANTINE_LABEL, refusal, releasePatch, type ReadablePlan } from '../plan.js';
import type { Action, ActionContext, ExecuteOutcome, Refusal, ResponseRow } from '../types.js';
import { approverNotValid, cluster, dryRun, failed, refusedByCluster, unknownOutcome, type DryRunLine } from './common.js';

interface Inverse {
  podUid: string;
  isolationId: string;
  policy: string;
}

/** The undo stored by the isolation, accepted only in exactly the shape we write. */
export function readInverse(original: ResponseRow | null): Inverse | null {
  if (!original || original.kind !== 'isolate') return null;
  const v = original.inverse as { pod_uid?: unknown; label?: { key?: unknown; value?: unknown }; policy_name?: unknown } | null;
  if (!v || typeof v.pod_uid !== 'string' || v.label?.key !== QUARANTINE_LABEL || v.label.value !== original.id || v.policy_name !== policyName(original.id)) return null;
  return { podUid: v.pod_uid, isolationId: original.id, policy: v.policy_name };
}

interface State {
  pod: PodInfo | null;
  policy: PolicyInfo | null;
  removeLabel: boolean;
  deletePolicy: boolean;
  notes: string[];
}

async function look(ctx: ActionContext, request: ResponseRow, inverse: Inverse): Promise<State> {
  const api = cluster(ctx);
  const { target_namespace: namespace, target_pod: name } = request;
  const pod = await ctx.call({ verb: 'get', resource: 'pods', name }, () => api.getPod(namespace, name));
  const policy = await ctx.call({ verb: 'get', resource: 'networkpolicies', name: inverse.policy }, () => api.getPolicy(namespace, inverse.policy));
  const notes: string[] = [];
  const same = pod !== null && pod.uid === inverse.podUid;
  const value = pod?.labels?.[QUARANTINE_LABEL];
  const removeLabel = same && value === inverse.isolationId;
  if (!pod) notes.push('The pod no longer exists: only the NetworkPolicy is deleted.');
  else if (!same) notes.push('The pod was replaced since it was isolated (different UID): only the NetworkPolicy is deleted.');
  else if (value === undefined) notes.push('The quarantine label is already gone from the pod.');
  else if (!removeLabel) notes.push('The pod carries the label of a different isolation, which is left alone.');
  if (!policy) notes.push('The NetworkPolicy is already gone.');
  return { pod, policy, removeLabel, deletePolicy: policy !== null, notes };
}

type Check = { ok: true; state: State; calls: DryRunLine[] } | { ok: false; error: Refusal; calls: DryRunLine[] } | { ok: 'retry'; why: string };

async function check(ctx: ActionContext, request: ResponseRow, inverse: Inverse): Promise<Check> {
  const api = cluster(ctx);
  const { target_namespace: namespace, target_pod: name } = request;
  const calls: DryRunLine[] = [];
  try {
    const state = await look(ctx, request, inverse);
    if (state.removeLabel) {
      calls.push(await dryRun(ctx, { verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, releasePatch(inverse.podUid, inverse.isolationId), { dryRun: true })));
    }
    if (state.deletePolicy) {
      calls.push(await dryRun(ctx, { verb: 'delete', resource: 'networkpolicies', name: inverse.policy }, () => api.deletePolicy(namespace, inverse.policy, { dryRun: true })));
    }
    const refused = calls.find((c) => !c.ok);
    return refused ? { ok: false, error: refusal('dry_run_refused', refused.message), calls } : { ok: true, state, calls };
  } catch (err) {
    if (unknownOutcome(err)) return { ok: 'retry', why: (err as Error).message };
    return { ok: false, error: refusedByCluster(err), calls };
  }
}

function readablePlan(request: ResponseRow, inverse: Inverse, state: State): ReadablePlan {
  const target = `${request.target_namespace}/${request.target_pod}`;
  const steps = [
    ...state.notes,
    ...(state.removeLabel ? [`Remove the label ${QUARANTINE_LABEL} from pod ${request.target_pod}. This ends the isolation at once.`] : []),
    ...(state.deletePolicy ? [`Delete NetworkPolicy ${inverse.policy} in ${request.target_namespace}.`] : []),
  ];
  return {
    summary: `Undo the isolation of pod ${target}.`,
    steps,
    objects: [
      ...(state.removeLabel ? [{ title: `JSON Patch for pod ${request.target_pod}`, body: releasePatch(inverse.podUid, inverse.isolationId) }] : []),
      ...(state.deletePolicy ? [{ title: 'NetworkPolicy to delete', body: { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: inverse.policy, namespace: request.target_namespace } } }] : []),
    ],
  };
}

const noInverse = () => ({ code: 'dry_run_refused', message: 'The original isolation has no stored undo' });

export const undo: Action = {
  needsCluster: true,

  async plan(ctx, request) {
    if (!ctx.namespaces.includes(request.target_namespace)) return { ok: false, error: refusal('namespace_not_allowed') };
    const inverse = readInverse(ctx.original);
    if (!inverse) return { ok: false, error: noInverse() };
    const c = await check(ctx, request, inverse);
    if (c.ok === 'retry') return c;
    if (!c.ok) return { ok: false, error: c.error, dryRun: { passed: false, calls: c.calls } };
    return { ok: true, plan: readablePlan(request, inverse, c.state), dryRun: { passed: true, calls: c.calls } };
  },

  async execute(ctx, request, run): Promise<ExecuteOutcome> {
    if (!ctx.namespaces.includes(request.target_namespace)) return failed('namespace_not_allowed', refusal('namespace_not_allowed').message);
    const inverse = readInverse(ctx.original);
    if (!inverse) return failed(noInverse().code, noInverse().message);

    const c = await check(ctx, request, inverse);
    if (c.ok === 'retry') return run.resumed ? { status: 'retry', why: c.why } : failed('cluster_unreachable', `Nothing was changed: ${c.why}`);
    if (!c.ok) return failed(c.error.code, c.error.message);
    const { state } = c;
    const result = (message: string) => ({ message, notes: state.notes, policy_name: inverse.policy });

    // Nothing left to change: it is undone, whoever did it.
    if (!state.removeLabel && !state.deletePolicy) return { status: 'done', result: result('The isolation was already undone') };
    if (!(await ctx.approverStillValid())) return approverNotValid();
    if (!ctx.execute) {
      return { status: 'simulated', result: { ...result('RESPONSE_EXECUTE is off: every check passed and nothing was changed'), dry_run: { passed: true, calls: c.calls } } };
    }

    const api = cluster(ctx);
    const { target_namespace: namespace, target_pod: name } = request;
    if (state.removeLabel) {
      try {
        await ctx.call({ verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, releasePatch(inverse.podUid, inverse.isolationId), { dryRun: false }));
      } catch (err) {
        if (!(err instanceof ClusterError)) throw err;
        let now: State;
        try {
          now = await look(ctx, request, inverse);
        } catch (again) {
          return { status: 'retry', why: (again as Error).message };
        }
        if (now.removeLabel) return failed('patch_failed', `The label could not be removed; the pod is still isolated: ${err.message}`);
      }
    }
    if (state.deletePolicy) {
      try {
        await ctx.call({ verb: 'delete', resource: 'networkpolicies', name: inverse.policy }, () => api.deletePolicy(namespace, inverse.policy, { dryRun: false }));
      } catch (err) {
        if (!(err instanceof ClusterError)) throw err;
        if (err.status !== 404) {
          if (err.transient || err.status === 401) return { status: 'retry', why: err.message };
          return failed('delete_failed', `The pod is no longer isolated, but the NetworkPolicy ${inverse.policy} could not be deleted: ${err.message}`);
        }
      }
    }
    return { status: 'done', result: result(state.removeLabel ? 'The isolation is undone' : 'The NetworkPolicy is deleted') };
  },

  inverse: () => null,
};
