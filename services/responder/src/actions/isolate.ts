// Isolate pod: a deny-all NetworkPolicy plus one label that makes it select the pod.
// The pod keeps running, so it can still be inspected.
import type { PodInfo } from '../cluster.js';
import { isolatePlan, isolationPolicy, podRefusal, policyName, policyRefusal, QUARANTINE_LABEL, quarantinePatch, refusal } from '../plan.js';
import type { Action, ActionContext, Refusal, ResponseRow } from '../types.js';
import { cluster, dryRun, refusedByCluster, unknownOutcome, type DryRunLine } from './common.js';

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
    calls.push(await dryRun(ctx, { verb: 'create', resource: 'networkpolicies', name: policyName(id) }, () => api.createPolicy(namespace, isolationPolicy(request), { dryRun: true })));
    calls.push(await dryRun(ctx, { verb: 'patch', resource: 'pods', name }, () => api.patchPod(namespace, name, quarantinePatch(pod.uid, id, pod.labels !== null), { dryRun: true })));
    const refused = calls.find((c) => !c.ok);
    if (refused) return { ok: false, error: refusal('dry_run_refused', refused.message), dryRun: { passed: false, calls } };
    return { ok: true, pod, dryRun: { passed: true, calls } };
  } catch (err) {
    if (unknownOutcome(err)) return { ok: 'retry', why: (err as Error).message };
    return { ok: false, error: refusedByCluster(err) };
  }
}

export const isolate: Action = {
  needsCluster: true,

  async plan(ctx, request) {
    const a = await assess(ctx, request);
    if (a.ok === 'retry') return a;
    if (!a.ok) return { ok: false, error: a.error, dryRun: a.dryRun };
    return { ok: true, plan: isolatePlan(request, a.pod.uid, a.pod.labels !== null), dryRun: a.dryRun, targetUid: a.pod.uid };
  },

  async execute() {
    return { status: 'failed', result: { code: 'not_implemented', message: 'Isolation is not carried out yet' } };
  },

  inverse: (request) => ({ pod_uid: request.target_uid, label: { key: QUARANTINE_LABEL, value: request.id }, policy_name: policyName(request.id) }),
};
