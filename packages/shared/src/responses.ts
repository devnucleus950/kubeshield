// Phase 5: the words of the response workflow, shared by the responder and the tests.
// The web app keeps its own copy (it imports no workspace package); a test compares them.
// The database (migration 011) is what actually enforces the moves.

export const RESPONSE_KINDS = ['alert', 'isolate', 'undo'] as const;
export type ResponseKind = (typeof RESPONSE_KINDS)[number];

export const OPEN_STATUSES = ['planning', 'awaiting_approval', 'approved', 'executing'] as const;
export const TERMINAL_STATUSES = ['invalid', 'rejected', 'cancelled', 'expired', 'done', 'failed', 'simulated'] as const;
export const RESPONSE_STATUSES = [...OPEN_STATUSES, ...TERMINAL_STATUSES] as const;
export type ResponseStatus = (typeof RESPONSE_STATUSES)[number];

export const AUDIT_EVENTS = [
  'requested',
  'planned',
  'invalid',
  'cancelled',
  'approved',
  'rejected',
  'expired',
  'executing',
  'done',
  'failed',
  'simulated',
  'k8s_call',
] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/** Why a plan was refused (or an execution failed), shown to the user as written. */
export const REFUSALS = {
  namespace_not_allowed: 'KubeShield may not act in this namespace',
  pod_not_found: 'The pod no longer exists',
  pod_replaced: 'The pod was replaced since the incident (different UID)',
  pod_finished: 'The pod has already stopped',
  host_network: "This pod uses the node's network; a NetworkPolicy cannot isolate it",
  already_isolated: 'This pod is already isolated',
  partial_isolation: 'Another NetworkPolicy allows traffic to this pod, so isolation would be partial',
  dry_run_refused: 'The cluster refused the change in a dry run',
} as const;
export type RefusalCode = keyof typeof REFUSALS;

/** Namespaces that may never be in RESPONSE_NAMESPACES. */
export const FORBIDDEN_RESPONSE_NAMESPACES = ['kube-system', 'kube-public', 'kube-node-lease', 'local-path-storage', 'kubeshield-system'] as const;

/** DNS-1123 label (namespace names). */
export function isDns1123Label(name: string): boolean {
  return name.length <= 63 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name);
}

/** DNS-1123 subdomain (pod and NetworkPolicy names). */
export function isDns1123Subdomain(name: string): boolean {
  return name.length <= 253 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(name);
}
