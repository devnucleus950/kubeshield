// `inspect workloads`: what the k8s watcher has stored about the cluster.
import type pg from 'pg';
import { printTable } from '../table.js';

export interface WorkloadsOptions {
  namespace?: string;
  deleted: boolean; // include deleted pods
  json: boolean;
}

export async function workloads(pool: pg.Pool, opts: WorkloadsOptions): Promise<void> {
  const where: string[] = [];
  const values: unknown[] = [];
  if (opts.namespace) {
    values.push(opts.namespace);
    where.push(`w.namespace = $${values.length}`);
  }
  if (!opts.deleted) where.push('w.deleted_at IS NULL');
  const { rows } = await pool.query(
    `SELECT w.namespace, w.pod_name AS pod, w.owner_kind, w.owner_name, w.node_name, w.any_privileged AS privileged,
            count(c.container_id)::int AS containers,
            array_remove(array_agg(c.container_id_short ORDER BY c.container_name), NULL) AS container_ids,
            CASE WHEN w.deleted_at IS NULL THEN 'live' ELSE 'deleted' END AS state, w.pod_uid
       FROM workloads w LEFT JOIN workload_containers c ON c.pod_uid = w.pod_uid
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY w.pod_uid
      ORDER BY w.namespace, w.owner_name, w.pod_name`,
    values,
  );
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const shown = rows.map((r) => ({ ...r, owner: `${r.owner_kind}/${r.owner_name}` }));
  printTable(shown, [
    ['namespace', 'NAMESPACE'],
    ['pod', 'POD'],
    ['owner', 'OWNER'],
    ['node_name', 'NODE'],
    ['privileged', 'PRIVILEGED'],
    ['containers', 'CONTAINERS'],
    ['container_ids', 'CONTAINER IDS (12)'],
    ['state', 'STATE'],
  ]);
}
