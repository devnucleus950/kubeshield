// `inspect detections`: scored, explained detections, newest first.
// Suppressed detections are listed too (marked), because a security tool must
// show what it chose to ignore.
import type pg from 'pg';
import { cell, cut, printTable } from '../table.js';

export interface DetectionsOptions {
  limit: number;
  minScore?: number;
  stage?: string;
  rule?: string;
  suppressed: boolean; // only suppressed ones
  full: boolean;
  json: boolean;
}

export async function detections(pool: pg.Pool, opts: DetectionsOptions): Promise<void> {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replace('?', `$${values.length}`));
  };
  if (opts.minScore !== undefined) add('d.score_final >= ?', opts.minScore);
  if (opts.stage) add('d.stage = ?', opts.stage);
  if (opts.rule) add('d.rule_id = ?', opts.rule);
  if (opts.suppressed) where.push('d.suppressed');
  values.push(opts.limit);
  const { rows } = await pool.query(
    `SELECT d.created_at, d.score_final, d.severity, d.rule_id, d.stage, d.technique, d.reason, d.suppressed, d.suppression_id,
            e.event_id, e.occurred_at, e.namespace, e.pod, e.workload_kind, e.workload_name, e.enrichment_status
       FROM detections d JOIN events e ON e.event_id = d.event_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY e.occurred_at DESC, d.score_final DESC, d.rule_id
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
      workload: r.workload_name ? `${r.namespace}/${r.workload_kind}/${r.workload_name}` : `${r.namespace ?? '-'}/${r.pod ?? '-'} (${r.enrichment_status})`,
      reason: opts.full ? cell(r.reason) : cut(cell(r.reason), 80),
      suppressed: r.suppressed ? r.suppression_id : '',
    })),
    [
      ['occurred_at', 'TIME (UTC)'],
      ['score_final', 'SCORE'],
      ['severity', 'SEVERITY'],
      ['rule_id', 'RULE'],
      ['stage', 'STAGE'],
      ['workload', 'WORKLOAD'],
      ['suppressed', 'SUPPRESSED'],
      ['reason', 'REASON'],
    ],
  );
}
