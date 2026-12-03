// --pod <namespace>/<pod-name>: find a real pod in the workloads table (kept by
// the k8s watcher) so simulated attacks use its real container ID and get
// enriched like real ones. The simulator reads Postgres only; it never talks to
// Kubernetes itself.
import pg from 'pg';
import type { TargetContainer } from './scenario.js';

export interface PodTarget extends TargetContainer {
  namespace: string;
  pod: string;
  containerId: string;
}

export class TargetError extends Error {}

/** Parses "<namespace>/<pod-name>". */
export function parsePodRef(ref: string): { namespace: string; pod: string } {
  const m = /^([a-z0-9][a-z0-9-]{0,62})\/([a-z0-9][a-z0-9.-]{0,252})$/.exec(ref);
  if (!m) throw new TargetError(`--pod must look like <namespace>/<pod-name>, got "${ref}"`);
  return { namespace: m[1]!, pod: m[2]! };
}

/** --container-id must be what Falco sends: the first 12 hex characters. */
export function parseContainerId(id: string): string {
  const lower = id.toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(lower)) throw new TargetError(`--container-id must be 12 hex characters, got "${id}"`);
  return lower;
}

export async function lookupPod(databaseUrl: string | undefined, ref: string): Promise<PodTarget> {
  const { namespace, pod } = parsePodRef(ref);
  if (!databaseUrl) throw new TargetError('--pod needs DATABASE_URL (it is in .env)');
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    // The pod's first app container (not init or ephemeral), only while the pod is alive.
    const { rows } = await client.query<{
      container_id_short: string | null;
      container_name: string | null;
      image: string | null;
      node_name: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT c.container_id_short, c.container_name, c.image, w.node_name, w.deleted_at
         FROM workloads w LEFT JOIN workload_containers c ON c.pod_uid = w.pod_uid AND c.kind = 'app'
        WHERE w.namespace = $1 AND w.pod_name = $2
        ORDER BY w.last_seen DESC, c.container_name
        LIMIT 1`,
      [namespace, pod],
    );
    const row = rows[0];
    if (!row || row.deleted_at) {
      const live = await client.query<{ pod_name: string }>(
        'SELECT pod_name FROM workloads WHERE namespace = $1 AND deleted_at IS NULL ORDER BY pod_name LIMIT 10',
        [namespace],
      );
      const known = live.rows.map((r) => r.pod_name);
      throw new TargetError(
        `pod ${namespace}/${pod} is ${row ? 'deleted' : 'unknown'}. Is the k8s watcher running (npm run dev)?` +
          (known.length ? ` Live pods in ${namespace}: ${known.join(', ')}` : ` No live pods are known in ${namespace}.`) +
          ' See: npm run inspect -- workloads',
      );
    }
    if (!row.container_id_short) {
      throw new TargetError(`pod ${namespace}/${pod} has no running container with an ID yet; wait until it is Running`);
    }
    return {
      namespace,
      pod,
      containerId: row.container_id_short,
      containerName: row.container_name ?? undefined,
      image: row.image ?? undefined,
      hostname: row.node_name ?? undefined,
    };
  } catch (err) {
    if (err instanceof TargetError) throw err;
    throw new TargetError(`could not look up the pod in Postgres: ${(err as Error).message}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}
