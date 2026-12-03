// `inspect explain <event_id>`: one event in full, its workload, and every
// detection with its complete score breakdown. Answers "why did this score 90?".
import type pg from 'pg';
import { cell } from '../table.js';

const EVENT_FIELDS = [
  'event_id', 'occurred_at', 'received_at', 'origin', 'rule', 'priority', 'namespace', 'pod', 'container_id',
  'container_name', 'image', 'proc_name', 'proc_cmdline', 'proc_pid', 'proc_ppid', 'user_name', 'file_path',
  'remote_ip', 'remote_port', 'tags', 'enrichment_status', 'enriched_at', 'detected_at',
] as const;
const WORKLOAD_FIELDS = ['pod_uid', 'workload_kind', 'workload_name', 'service_account', 'node_name', 'workload_privileged', 'pod_labels'] as const;

function block(title: string, row: Record<string, unknown>, fields: readonly string[]): void {
  console.log(title);
  const width = Math.max(...fields.map((f) => f.length));
  for (const f of fields) console.log(`  ${f.padEnd(width)}  ${cell(row[f])}`);
  console.log();
}

export async function explain(pool: pg.Pool, eventId: string, json: boolean): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(eventId)) {
    console.error(`"${eventId}" is not an event ID (a UUID, as shown by inspect events or inspect detections --json)`);
    return false;
  }
  const event = (await pool.query('SELECT * FROM events WHERE event_id = $1', [eventId])).rows[0];
  if (!event) {
    console.error(`no event ${eventId}`);
    return false;
  }
  const { rows: dets } = await pool.query(
    `SELECT rule_id, rule_version, category, stage, technique, score_base, score_final, severity, score_breakdown,
            reason, suppressed, suppression_id, created_at
       FROM detections WHERE event_id = $1 ORDER BY score_final DESC, rule_id`,
    [eventId],
  );
  if (json) {
    const { raw: _raw, ...rest } = event;
    console.log(JSON.stringify({ event: rest, detections: dets }, null, 2));
    return true;
  }

  block('EVENT', event, EVENT_FIELDS);
  block(event.enrichment_status === 'enriched' ? 'WORKLOAD (as stored when the event was processed)' : `WORKLOAD: ${event.enrichment_status}`, event, WORKLOAD_FIELDS);
  if (dets.length === 0) {
    console.log(event.detected_at ? 'DETECTIONS: none (no rule matched)' : 'DETECTIONS: none yet (the rule engine has not run on this event)');
    return true;
  }
  console.log(`DETECTIONS (${dets.length})`);
  for (const d of dets) {
    console.log(`\n  ${d.rule_id} v${d.rule_version}  ${d.category} / ${d.stage}${d.technique ? ` / ${d.technique}` : ''}`);
    console.log(`  score ${d.score_final} (${d.severity})${d.suppressed ? `  SUPPRESSED by ${d.suppression_id}` : ''}`);
    let running = 0;
    for (const c of d.score_breakdown as { label: string; delta: number }[]) {
      running += c.delta;
      const sign = c.label === 'base score' ? ' ' : c.delta >= 0 ? '+' : '-';
      console.log(`    ${sign}${String(Math.abs(c.delta)).padStart(3)}  ${c.label.padEnd(28)} = ${running}`);
    }
    console.log(`  reason: ${cell(d.reason)}`);
  }
  return true;
}
