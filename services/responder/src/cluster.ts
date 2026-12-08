// What the responder needs from Kubernetes, as plain types: k8s.ts implements it with the
// official client, tests implement it with a fake. Nothing here imports the client.
import type { PermissionCheck } from './permissions.js';

/** The only things ever copied out of a pod. Never env, args, commands or volumes. */
export interface PodInfo {
  uid: string;
  phase: string;
  hostNetwork: boolean;
  /** null when the pod has no labels at all. */
  labels: Record<string, string> | null;
}

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key: string; operator: string; values?: string[] }[];
}

/** A NetworkPolicy spec has exactly four fields; the rules themselves are only counted. */
export interface PolicyInfo {
  name: string;
  labels: Record<string, string>;
  podSelector: LabelSelector;
  policyTypes: string[];
  ingressRules: number;
  egressRules: number;
}

export interface JsonPatchOp {
  op: 'test' | 'add' | 'remove';
  path: string;
  value?: unknown;
}

export interface NetworkPolicyObject {
  apiVersion: 'networking.k8s.io/v1';
  kind: 'NetworkPolicy';
  metadata: { name: string; namespace: string; labels: Record<string, string>; annotations: Record<string, string> };
  spec: { podSelector: { matchLabels: Record<string, string> }; policyTypes: ['Ingress', 'Egress'] };
}

export interface CallOptions {
  /** true sends dryRun=All: every check runs, nothing is stored. */
  dryRun: boolean;
}

export interface Cluster {
  canI(check: PermissionCheck): Promise<boolean>;
  /** null when there is no such pod. */
  getPod(namespace: string, name: string): Promise<PodInfo | null>;
  patchPod(namespace: string, name: string, ops: JsonPatchOp[], o: CallOptions): Promise<void>;
  listPolicies(namespace: string): Promise<PolicyInfo[]>;
  /** null when there is no such policy. */
  getPolicy(namespace: string, name: string): Promise<PolicyInfo | null>;
  createPolicy(namespace: string, policy: NetworkPolicyObject, o: CallOptions): Promise<void>;
  deletePolicy(namespace: string, name: string, o: CallOptions): Promise<void>;
}

/** Any failed call. `status` is the HTTP status, or null when no answer came back. */
export class ClusterError extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'ClusterError';
  }
  /** No answer, a server error or "too many requests": trying again may help. */
  get transient(): boolean {
    return this.status === null || this.status >= 500 || this.status === 429;
  }
}
