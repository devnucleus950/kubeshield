// Pure: from a request and what the cluster shows, either a refusal or the exact objects
// and a readable plan. Every name comes from the request id, so a retry can never make a
// second object. The user's reason text is never put into the cluster.
import { REFUSALS, type RefusalCode } from '@kubeshield/shared';
import type { JsonPatchOp, NetworkPolicyObject, PodInfo, PolicyInfo } from './cluster.js';
import { allowingPolicies } from './policies.js';
import type { Refusal, ResponseRow } from './types.js';

export const QUARANTINE_LABEL = 'kubeshield.io/quarantine';
export const policyName = (requestId: string) => `ks-isolate-${requestId}`;

/** A label key inside a JSON Patch path: "~" is written ~0 and "/" is written ~1. */
export const pointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
export const QUARANTINE_PATH = `/metadata/labels/${pointer(QUARANTINE_LABEL)}`;

export function refusal(code: RefusalCode, detail?: string): Refusal {
  return { code, message: detail ? `${REFUSALS[code]}: ${detail}` : REFUSALS[code] };
}

export function isolationPolicy(request: Pick<ResponseRow, 'id' | 'incident_id' | 'target_namespace'>): NetworkPolicyObject {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: policyName(request.id),
      namespace: request.target_namespace,
      labels: { 'app.kubernetes.io/managed-by': 'kubeshield', 'kubeshield.io/request': request.id },
      annotations: { 'kubeshield.io/incident': request.incident_id },
    },
    spec: { podSelector: { matchLabels: { [QUARANTINE_LABEL]: request.id } }, policyTypes: ['Ingress', 'Egress'] },
  };
}

/** Adds only the quarantine label; the "test" makes it fail on any other pod. */
export function quarantinePatch(uid: string, requestId: string, hasLabels: boolean): JsonPatchOp[] {
  return [
    { op: 'test', path: '/metadata/uid', value: uid },
    ...(hasLabels ? [] : [{ op: 'add' as const, path: '/metadata/labels', value: {} }]),
    { op: 'add', path: QUARANTINE_PATH, value: requestId },
  ];
}

/** Removes only the quarantine label, and only while it still names this isolation. */
export function releasePatch(uid: string, isolationId: string): JsonPatchOp[] {
  return [
    { op: 'test', path: '/metadata/uid', value: uid },
    { op: 'test', path: QUARANTINE_PATH, value: isolationId },
    { op: 'remove', path: QUARANTINE_PATH },
  ];
}

/** The existing policy is ours only if its spec and labels are exactly what we would create. */
export function isExpectedPolicy(existing: PolicyInfo, expected: NetworkPolicyObject): boolean {
  const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
  return (
    same(existing.podSelector, expected.spec.podSelector) &&
    same([...existing.policyTypes].sort(), [...expected.spec.policyTypes].sort()) &&
    existing.ingressRules === 0 &&
    existing.egressRules === 0 &&
    same(existing.labels, expected.metadata.labels)
  );
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]));
  return v;
}

/** Checks 2 and 3 of the plan: is this the pod, and can it be isolated at all? */
export function podRefusal(pod: PodInfo | null, expectedUid: string | null): Refusal | null {
  if (!pod) return refusal('pod_not_found');
  if (expectedUid && pod.uid !== expectedUid) return refusal('pod_replaced');
  if (pod.phase === 'Succeeded' || pod.phase === 'Failed') return refusal('pod_finished');
  if (pod.hostNetwork) return refusal('host_network');
  if (pod.labels && Object.hasOwn(pod.labels, QUARANTINE_LABEL)) return refusal('already_isolated');
  return null;
}

/** Check 4: no other policy may keep traffic open. */
export function policyRefusal(pod: PodInfo, policies: readonly PolicyInfo[], requestId: string): Refusal | null {
  const open = allowingPolicies(policies, { ...(pod.labels ?? {}), [QUARANTINE_LABEL]: requestId }, policyName(requestId));
  return open.length ? refusal('partial_isolation', `policy ${open.slice(0, 5).join(', ')}`) : null;
}

export interface ReadablePlan {
  summary: string;
  steps: string[];
  objects: { title: string; body: unknown }[];
}

/** Measured on kind's default plugin: an established connection survives a new policy. */
export const OPEN_CONNECTIONS_WARNING =
  'Warning: only new connections are certain to be blocked. A connection that is already open, such as a reverse shell, may keep working (it depends on the network plugin).';

export function isolatePlan(request: ResponseRow, uid: string, hasLabels: boolean): ReadablePlan {
  const target = `${request.target_namespace}/${request.target_pod}`;
  const name = policyName(request.id);
  return {
    summary: `Block new network connections to and from pod ${target}. It keeps running, so it can still be inspected.`,
    steps: [
      `Create NetworkPolicy ${name} in ${request.target_namespace}. It denies all traffic to and from pods carrying its label; no pod has it yet.`,
      `Add the label ${QUARANTINE_LABEL}=${request.id} to pod ${request.target_pod} (UID ${uid}). This switches the isolation on.`,
      OPEN_CONNECTIONS_WARNING,
      'To undo: remove the label, then delete the NetworkPolicy.',
    ],
    objects: [
      { title: 'NetworkPolicy to create', body: isolationPolicy(request) },
      { title: `JSON Patch for pod ${request.target_pod}`, body: quarantinePatch(uid, request.id, hasLabels) },
    ],
  };
}
