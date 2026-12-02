// Writes what the watcher learns to the workloads tables (section 11).
// Rows are never removed: a deleted pod only gets deleted_at, so events that
// arrive later (or are replayed) can still be enriched from it.
import type pg from 'pg';
import type { ExtractedPod } from './extract.js';
import type { Owner } from './owner.js';

/** Adds or refreshes one pod and its containers, in one transaction. */
export async function upsertPod(pool: pg.Pool, pod: ExtractedPod, owner: Owner): Promise<void> {
  const client = await pool.connect();
  const swallow = (): void => undefined; // see services/worker/src/store.ts: avoid a crash if Postgres dies mid-query
  client.on('error', swallow);
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO workloads (pod_uid, namespace, pod_name, node_name, owner_kind, owner_name, service_account,
                              labels, host_network, host_pid, host_ipc, any_privileged)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)
       ON CONFLICT (pod_uid) DO UPDATE SET
         node_name = EXCLUDED.node_name, owner_kind = EXCLUDED.owner_kind, owner_name = EXCLUDED.owner_name,
         service_account = EXCLUDED.service_account, labels = EXCLUDED.labels,
         host_network = EXCLUDED.host_network, host_pid = EXCLUDED.host_pid, host_ipc = EXCLUDED.host_ipc,
         any_privileged = EXCLUDED.any_privileged, last_seen = now()`,
      [
        pod.uid, pod.namespace, pod.name, pod.nodeName, owner.kind, owner.name, pod.serviceAccount,
        JSON.stringify(pod.labels), pod.hostNetwork, pod.hostPID, pod.hostIPC,
        pod.containers.some((c) => c.privileged === true),
      ],
    );
    // A container with no ID yet (still starting) is stored once a later update brings its ID.
    for (const c of pod.containers) {
      if (!c.containerId) continue;
      await client.query(
        `INSERT INTO workload_containers (container_id, container_id_short, pod_uid, container_name, kind, image, privileged)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (container_id) DO UPDATE SET
           container_name = EXCLUDED.container_name, kind = EXCLUDED.kind, image = EXCLUDED.image, privileged = EXCLUDED.privileged`,
        [c.containerId, c.containerId.slice(0, 12), pod.uid, c.name, c.kind, c.image, c.privileged === true],
      );
    }
    await client.query('COMMIT');
    client.removeListener('error', swallow);
    client.release();
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.removeListener('error', swallow);
    client.release(err as Error);
    throw err;
  }
}

/** Marks a pod gone. Returns false if it was unknown or already marked. */
export async function markDeleted(pool: pg.Pool, podUid: string): Promise<boolean> {
  const r = await pool.query('UPDATE workloads SET deleted_at = now() WHERE pod_uid = $1 AND deleted_at IS NULL', [podUid]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * After the initial list: any pod we think is alive but the cluster no longer
 * has was deleted while the watcher was off. Returns the UIDs it marked.
 */
export async function reconcile(pool: pg.Pool, liveUids: readonly string[]): Promise<string[]> {
  const r = await pool.query<{ pod_uid: string }>(
    `UPDATE workloads SET deleted_at = now()
      WHERE deleted_at IS NULL AND NOT (pod_uid = ANY($1::text[]))
      RETURNING pod_uid`,
    [[...liveUids]],
  );
  return r.rows.map((x) => x.pod_uid);
}

export async function countWorkloads(pool: pg.Pool): Promise<{ live: number; deleted: number }> {
  const r = await pool.query<{ live: string; deleted: string }>(
    `SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS live, count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted FROM workloads`,
  );
  return { live: Number(r.rows[0]?.live ?? 0), deleted: Number(r.rows[0]?.deleted ?? 0) };
}
