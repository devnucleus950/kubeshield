// `inspect events`: the latest stored events with their workload and enrichment status.
import type pg from 'pg';
import { cut, printTable } from '../table.js';

export interface EventsOptions {
  limit: number;
  namespace?: string;
  pod?: string;
  status?: string;
  json: boolean;
}

export async function events(pool: pg.Pool, opts: EventsOptions): Promise<void> {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replace('?', `$${values.length}`));
  };
  if (opts.namespace) add('namespace = ?', opts.namespace);
  if (opts.pod) add('pod = ?', opts.pod);
  if (opts.status) add('enrichment_status = ?', opts.status);
  values.push(opts.limit);
  const { rows } = await pool.query(
    `SELECT event_id, occurred_at, rule, priority, origin, namespace, pod, workload_kind, workload_name, enrichment_status,
            detected_at IS NOT NULL AS detected
       FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY occurred_at DESC, event_id
      LIMIT $${values.length}`,
    values,
  );
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  printTable(
    rows.map((r) => ({
      ...r,
      rule: cut(r.rule, 45),
      where: `${r.namespace ?? '-'}/${r.pod ?? '-'}`,
      workload: r.workload_name ? `${r.workload_kind}/${r.workload_name}` : null,
    })),
    [
      ['occurred_at', 'TIME (UTC)'],
      ['rule', 'RULE'],
      ['origin', 'ORIGIN'],
      ['where', 'NAMESPACE/POD'],
      ['workload', 'WORKLOAD'],
      ['enrichment_status', 'ENRICHMENT'],
      ['detected', 'DETECTED'],
      ['event_id', 'EVENT ID'],
    ],
  );
}
