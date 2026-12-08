// Isolate pod: a deny-all NetworkPolicy plus one label that makes it select the pod.
// The pod keeps running, so it can still be inspected.
//
// Order matters: the policy alone selects nothing, because no pod has its label yet, so a
// crash after creating it is harmless. The label is the switch that turns isolation on.
//
// The promises of execute():
//   * "done" only when the pod (same UID) carries the label AND the policy is exactly ours;
//   * never "failed" or "simulated" while the pod carries this request's label;
//   * a failure leaves the cluster as it was;
//   * if the real state cannot be seen, no verdict: stay in executing and look again.
import { ClusterError, type PodInfo } from '../cluster.js';
import {
  isExpectedPolicy,
  isolatePlan,
  isolationPolicy,
  podRefusal,
  policyName,
  policyRefusal,
  QUARANTINE_LABEL,
  quarantinePatch,
  refusal,
  releasePatch,
} from '../plan.js';
import type { Action, ActionContext, ExecuteOutcome, Refusal, ResponseRow } from '../types.js';
import { approverNotValid, cluster, dryRun, failed, refusedByCluster, unknownOutcome, type DryRunLine } from './common.js';

export type Assessment =
  | { ok: true; pod: PodInfo; dryRun: { passed: true; calls: DryRunLine[] } }
  | { ok: false; error: Refusal; dryRun?: { passed: false; calls: DryRunLine[] } }
  | { ok: 'retry'; why: string };

/**
 * Plan checks 1 to 5 against the live cluster. Used when the request is made and again
 * right before acting. Nothing is stored in the cluster: the writes are dry runs.
 */
export async function assess(ctx: ActionContext, request: ResponseRow): Promise<Assessment> {
  const { target_namespace: namespace, target_pod: name, id } = request;
  // 1. Before any cluster call.
  if (!ctx.namespaces.includes(namespace)) return { ok: false, error: refusal('namespace_not_allowed') };
  const api = cluster(ctx);
  try {
    // 2 and 3. The pod, its identity and whether it can be isolated.
    const pod = await ctx.call({ verb: 'get', resource: 'pods', name }, () => api.getPod(namespace, name));
    const bad = podRefusal(pod, request.target_uid);
    if (bad || !pod) return { ok: false, error: bad ?? refusal('pod_not_found') };
    // 4. Other policies.
    const policies = await ctx.call({ verb: 'list', resource: 'networkpolicies', name: '' }, () => api.listPolicies(namespace));
    const partial = policyRefusal(pod, policies, id);
    if (partial) return { ok: false, error: partial };
    // 5. The cluster's own verdict on both writes.
    const calls: DryRunLine[] = [];
    let create = await dryRun(ctx, { verb: 'create', resource: 'networkpolicies', name: policyName(id) }, () => api.createPolicy(namespace, isolationPolicy(request), { dryRun: true }));
    if (!create.ok && create.status === 409) {
      // A resumed run: the policy is there already. It counts only if it is exactly ours.
      const existing = await ctx.call({ verb: 'get', resource: 'networkpolicies', name: policyName(id) }, () => api.getPolicy(namespace, policyName(id)));
      if (existing && isExpectedPolicy(existing, isolationPolicy(request))) create = { ...create, ok: true, message: 'it already exists, exactly as expected' };
    }
    calls.push(create);
    calls.push(await dryRun(ctx, { verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, quarantinePatch(pod.uid, id, pod.labels !== null), { dryRun: true })));
    const refused = calls.find((c) => !c.ok);
    if (refused) return { ok: false, error: refusal('dry_run_refused', refused.message), dryRun: { passed: false, calls } };
    return { ok: true, pod, dryRun: { passed: true, calls } };
  } catch (err) {
    if (unknownOutcome(err)) return { ok: 'retry', why: (err as Error).message };
    return { ok: false, error: refusedByCluster(err) };
  }
}

const label = (pod: PodInfo | null) => pod?.labels?.[QUARANTINE_LABEL];

/**
 * A resumed run starts by looking. If the pod already carries our label, the isolation is on:
 * either it is complete (same UID, exactly our policy) and we say "done", or something is
 * wrong and we take the label off again before saying "failed". null: not labelled, go on.
 */
async function settleResumed(ctx: ActionContext, request: ResponseRow): Promise<ExecuteOutcome | null> {
  const api = cluster(ctx);
  const { target_namespace: namespace, target_pod: name, id } = request;
  try {
    const pod = await ctx.call({ verb: 'get', resource: 'pods', name }, () => api.getPod(namespace, name));
    if (label(pod) !== id) return null;
    const existing = await ctx.call({ verb: 'get', resource: 'networkpolicies', name: policyName(id) }, () => api.getPolicy(namespace, policyName(id)));
    const ours = existing !== null && isExpectedPolicy(existing, isolationPolicy(request));
    if (pod!.uid === request.target_uid && ours) return done(request, 'The isolation had already been applied');

    // Not what was approved. With the switch off we may change nothing, and must not call
    // it failed while the label is there: leave it for a person.
    if (!ctx.execute) return { status: 'retry', why: 'the pod carries this label but the isolation is not as approved; RESPONSE_EXECUTE is off, so nothing is changed' };
    // Lift our own label; leave a policy we did not write alone.
    await ctx.call({ verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, releasePatch(pod!.uid, id), { dryRun: false }));
    if (ours) await removePolicy(ctx, request);
    const why = pod!.uid !== request.target_uid ? refusal('pod_replaced').message : existing ? 'the policy is not the one that was approved (left in place for you to inspect)' : 'the policy is missing';
    return failed(pod!.uid !== request.target_uid ? 'pod_replaced' : 'policy_conflict', `The quarantine label was removed again: ${why}`);
  } catch (err) {
    if (!(err instanceof ClusterError)) throw err;
    return { status: 'retry', why: err.message };
  }
}

/**
 * After an interrupted run: removes our own, exactly expected, still unused policy, so a
 * failure leaves the cluster as it was. Returns "retry" if the cluster could not be asked.
 */
async function removeLeftover(ctx: ActionContext, request: ResponseRow): Promise<ExecuteOutcome | null> {
  if (!ctx.execute || !ctx.namespaces.includes(request.target_namespace)) return null;
  const api = cluster(ctx);
  const name = policyName(request.id);
  try {
    const existing = await ctx.call({ verb: 'get', resource: 'networkpolicies', name }, () => api.getPolicy(request.target_namespace, name));
    if (existing && isExpectedPolicy(existing, isolationPolicy(request))) await removePolicy(ctx, request);
    return null;
  } catch (err) {
    if (!(err instanceof ClusterError)) throw err;
    return { status: 'retry', why: `could not clean up after the interrupted run: ${err.message}` };
  }
}

/** The two real calls, with the way back if the second one does not happen. */
async function apply(ctx: ActionContext, request: ResponseRow, patch: ReturnType<typeof quarantinePatch>): Promise<ExecuteOutcome> {
  const api = cluster(ctx);
  const { target_namespace: namespace, target_pod: name, id } = request;
  const policy = isolationPolicy(request);
  const readPolicy = () => ctx.call({ verb: 'get', resource: 'networkpolicies', name: policy.metadata.name }, () => api.getPolicy(namespace, policy.metadata.name));

  // Step 4: the policy.
  try {
    await ctx.call({ verb: 'create', resource: 'networkpolicies', name: policy.metadata.name }, () => api.createPolicy(namespace, policy, { dryRun: false }));
  } catch (err) {
    if (!(err instanceof ClusterError)) throw err;
    let existing;
    try {
      existing = await readPolicy();
    } catch (again) {
      return { status: 'retry', why: (again as Error).message };
    }
    const ours = existing !== null && isExpectedPolicy(existing, policy);
    if (err.status === 409) {
      // Already there (a resumed run): exactly ours counts as done, anything else fails.
      if (!ours) return failed('policy_conflict', `A NetworkPolicy named ${policy.metadata.name} exists and is not the one that was approved`);
    } else {
      if (ours) {
        const undone = await rollBack(ctx, request);
        if (undone) return undone;
      }
      return failed('create_failed', `The NetworkPolicy could not be created: ${err.message}`);
    }
  }
  ctx.crashPoint('policy');

  // Step 5: the label.
  try {
    await ctx.call({ verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, patch, { dryRun: false }));
  } catch (err) {
    if (!(err instanceof ClusterError)) throw err;
    // Did it happen anyway (the answer was lost, or the retry met our own label)?
    let pod: PodInfo | null;
    try {
      pod = await ctx.call({ verb: 'get', resource: 'pods', name }, () => api.getPod(namespace, name));
    } catch (again) {
      return { status: 'retry', why: (again as Error).message };
    }
    if (label(pod) === id && pod!.uid === request.target_uid) return done(request, 'The pod is isolated');
    const undone = await rollBack(ctx, request);
    if (undone) return undone;
    return failed('patch_failed', `The pod could not be labelled, so the NetworkPolicy was removed again: ${err.message}`);
  }
  return done(request, 'The pod is isolated');
}

async function removePolicy(ctx: ActionContext, request: ResponseRow): Promise<void> {
  const api = cluster(ctx);
  const name = policyName(request.id);
  try {
    await ctx.call({ verb: 'delete', resource: 'networkpolicies', name }, () => api.deletePolicy(request.target_namespace, name, { dryRun: false }));
  } catch (err) {
    if (!(err instanceof ClusterError && err.status === 404)) throw err; // already gone: fine
  }
}

/** Removes the policy this request made. Returns "retry" if that could not be done. */
async function rollBack(ctx: ActionContext, request: ResponseRow): Promise<ExecuteOutcome | null> {
  try {
    await removePolicy(ctx, request);
    return null;
  } catch (err) {
    if (!(err instanceof ClusterError)) throw err;
    return { status: 'retry', why: `could not remove the policy again: ${err.message}` };
  }
}

function done(request: ResponseRow, message: string): ExecuteOutcome {
  return {
    status: 'done',
    result: { message, policy_name: policyName(request.id), pod_uid: request.target_uid, label: `${QUARANTINE_LABEL}=${request.id}` },
  };
}

export const isolate: Action = {
  needsCluster: true,

  async plan(ctx, request) {
    const a = await assess(ctx, request);
    if (a.ok === 'retry') return a;
    if (!a.ok) return { ok: false, error: a.error, dryRun: a.dryRun };
    return { ok: true, plan: isolatePlan(request, a.pod.uid, a.pod.labels !== null), dryRun: a.dryRun, targetUid: a.pod.uid };
  },

  async execute(ctx, request, run) {
    if (run.resumed) {
      // The allowlist comes first, also when looking at an interrupted run. If the namespace
      // was taken off the list meanwhile, the state is unknown to us: no calls, no verdict.
      if (!ctx.namespaces.includes(request.target_namespace)) {
        return { status: 'retry', why: 'the namespace is no longer in RESPONSE_NAMESPACES; check the pod by hand, or add the namespace back' };
      }
      const settled = await settleResumed(ctx, request);
      if (settled) return settled;
    }
    // A resumed run that ends in failure also removes the policy the earlier run made.
    const giveUp = async (outcome: ExecuteOutcome) => (run.resumed ? ((await removeLeftover(ctx, request)) ?? outcome) : outcome);
    if (!(await ctx.approverStillValid())) return giveUp(approverNotValid());

    // Plan steps 1 to 5 again, against the cluster as it is now.
    const a = await assess(ctx, request);
    if (a.ok === 'retry') {
      // First run: nothing has been applied, so "failed" is true. Resumed: look again later.
      return run.resumed ? { status: 'retry', why: a.why } : failed('cluster_unreachable', `Nothing was changed: ${a.why}`);
    }
    if (!a.ok) return giveUp(failed(a.error.code, a.error.message, { dry_run: a.dryRun }));

    const policy = isolationPolicy(request);
    const patch = quarantinePatch(a.pod.uid, request.id, a.pod.labels !== null);
    if (!ctx.execute) {
      return {
        status: 'simulated',
        result: {
          message: run.resumed
            ? 'RESPONSE_EXECUTE is off: the pod is not isolated and nothing more was changed (an unused policy from the interrupted run may remain)'
            : 'RESPONSE_EXECUTE is off: every check passed and nothing was changed',
          would_have: [`create NetworkPolicy ${policy.metadata.name}`, `label pod ${request.target_pod} ${QUARANTINE_LABEL}=${request.id}`],
          dry_run: a.dryRun,
        },
      };
    }
    return apply(ctx, request, patch);
  },

  inverse: (request) => ({ pod_uid: request.target_uid, label: { key: QUARANTINE_LABEL, value: request.id }, policy_name: policyName(request.id) }),
};
