// Contracts for what the watcher stores (section 8.1, 8.2) and the enrichment
// the worker copies onto each event (section 8.3). Mirrors migrations 002 and 003.

export const ORIGINS = ['runtime', 'k8s-watch'] as const;
export type Origin = (typeof ORIGINS)[number];

export const CONTAINER_KINDS = ['app', 'init', 'ephemeral'] as const;
export type ContainerKind = (typeof CONTAINER_KINDS)[number];

export const ENRICHMENT_STATUSES = ['enriched', 'missing', 'not_applicable'] as const;
export type EnrichmentStatus = (typeof ENRICHMENT_STATUSES)[number];

/** One pod instance (table `workloads`). */
export interface Workload {
  pod_uid: string;
  namespace: string;
  pod_name: string;
  node_name: string | null;
  owner_kind: string; // Deployment, DaemonSet, StatefulSet, Job, Node, ... or Pod
  owner_name: string;
  service_account: string | null;
  labels: Record<string, string>;
  host_network: boolean;
  host_pid: boolean;
  host_ipc: boolean;
  any_privileged: boolean;
  first_seen: string; // ISO timestamp
  last_seen: string;
  deleted_at: string | null;
}

/** One container of a pod (table `workload_containers`). */
export interface WorkloadContainer {
  container_id: string; // 64 hex characters, runtime prefix removed
  container_id_short: string; // first 12 characters: what Falco sends
  pod_uid: string;
  container_name: string;
  kind: ContainerKind;
  image: string;
  privileged: boolean;
}

/** The columns migration 003 added to `events`, filled by the worker. */
export interface EventEnrichment {
  origin: Origin;
  pod_uid: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  service_account: string | null;
  node_name: string | null;
  pod_labels: Record<string, string> | null;
  workload_privileged: boolean | null;
  enrichment_status: EnrichmentStatus;
  enriched_at: string | null;
  detected_at: string | null;
}
