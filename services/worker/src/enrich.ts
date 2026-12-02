// Enrichment (section 12, step 3): attach the workload each event came from.
// The whole batch costs ONE query against the tables the watcher keeps current;
// the worker itself never talks to Kubernetes.
import type { EnrichmentStatus, EventEnrichment, NormalizedEvent, Origin } from '@kubeshield/shared';

/** An event ready for enrichment: its origin and, for watcher events only, the pod it names. */
export interface Enrichable {
  event: NormalizedEvent;
  origin: Origin;
  /** From ks.pod_uid, which is read only on watcher events. */
  podUid: string | null;
}

/** Everything migration 003 added to events, except detected_at (set after the rules ran). */
export type Enrichment = Omit<EventEnrichment, 'detected_at'>;

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

interface WorkloadRow {
  matched_by: 'container' | 'pod';
  key: string;
  pod_uid: string;
  owner_kind: string;
  owner_name: string;
  service_account: string | null;
  node_name: string | null;
  labels: Record<string, string>;
  any_privileged: boolean;
}

/**
 * Falco sends the first 12 characters of a container ID; a full 64-character ID
 * is shortened the same way. Anything else (Falco uses "host" for events outside
 * any container) is not a container ID.
 */
export function shortContainerId(id: string | null): string | null {
  if (!id) return null;
  const lower = id.toLowerCase();
  return /^[0-9a-f]{12,64}$/.test(lower) ? lower.slice(0, 12) : null;
}

// Pods matched by container ID and by pod UID, in one round trip. Newest first,
// so if two pods ever share a short ID, the most recently seen one wins (section 8.2).
export const LOOKUP_SQL = `
SELECT 'container' AS matched_by, wc.container_id_short AS key, w.pod_uid, w.owner_kind, w.owner_name,
       w.service_account, w.node_name, w.labels, w.any_privileged, w.last_seen
  FROM workload_containers wc JOIN workloads w ON w.pod_uid = wc.pod_uid
 WHERE wc.container_id_short = ANY($1::text[])
UNION ALL
SELECT 'pod', w.pod_uid, w.pod_uid, w.owner_kind, w.owner_name,
       w.service_account, w.node_name, w.labels, w.any_privileged, w.last_seen
  FROM workloads w
 WHERE w.pod_uid = ANY($2::text[])
 ORDER BY last_seen DESC`;

const NONE = (origin: Origin, status: EnrichmentStatus, podUid: string | null): Enrichment => ({
  origin,
  pod_uid: podUid,
  workload_kind: null,
  workload_name: null,
  service_account: null,
  node_name: null,
  pod_labels: null,
  workload_privileged: null,
  enrichment_status: status,
  enriched_at: null,
});

/** Enriches a batch with at most one query. Deleted pods still match: their rows are kept on purpose. */
export async function enrichBatch(db: Queryable, items: readonly Enrichable[], now = new Date()): Promise<Enrichment[]> {
  const shortIds = new Set<string>();
  const podUids = new Set<string>();
  for (const item of items) {
    if (item.podUid) podUids.add(item.podUid);
    const short = shortContainerId(item.event.container_id);
    if (short) shortIds.add(short);
  }

  const byContainer = new Map<string, WorkloadRow>();
  const byPod = new Map<string, WorkloadRow>();
  if (shortIds.size > 0 || podUids.size > 0) {
    const { rows } = await db.query(LOOKUP_SQL, [[...shortIds], [...podUids]]);
    for (const row of rows as WorkloadRow[]) {
      const map = row.matched_by === 'container' ? byContainer : byPod;
      if (!map.has(row.key)) map.set(row.key, row); // rows come newest first
    }
  }

  const enrichedAt = now.toISOString();
  return items.map((item) => {
    const short = shortContainerId(item.event.container_id);
    // A pod UID (from the watcher) is the most precise link, so it wins.
    const found = (item.podUid ? byPod.get(item.podUid) : undefined) ?? (short ? byContainer.get(short) : undefined);
    if (!found) return NONE(item.origin, item.podUid || short ? 'missing' : 'not_applicable', item.podUid);
    return {
      origin: item.origin,
      pod_uid: found.pod_uid,
      workload_kind: found.owner_kind,
      workload_name: found.owner_name,
      service_account: found.service_account,
      node_name: found.node_name,
      pod_labels: found.labels,
      workload_privileged: found.any_privileged,
      enrichment_status: 'enriched',
      enriched_at: enrichedAt,
    };
  });
}
