// Phase 3 views:
//   inspect incidents [--open] [--min-score N] [--limit N] [--errors]
//   inspect incident <id-prefix>     title, summary, risk lines that add up, timeline, tree
//   inspect tree <id-prefix>         just the tree
// An id prefix needs at least 6 characters; an ambiguous one lists the matches and fails.
// Every value that came from inside a container (command lines, names, the
// explanation built from them) is passed through the sanitiser before printing.
import type pg from 'pg';
import { duration, sanitize } from '@kubeshield/correlation';
import { cell, printTable } from '../table.js';
import { renderTree, type RenderNode, type RuleRef } from '../tree-render.js';

export const MIN_PREFIX = 6;
const PREFIX = /^[0-9a-f-]{6,36}$/;

export interface IncidentsOptions {
  open: boolean;
  minScore?: number;
  limit: number;
  errors: boolean;
  json: boolean;
}

const shortId = (id: string) => id.slice(0, 8);

export async function incidents(pool: pg.Pool, opts: IncidentsOptions): Promise<void> {
  if (opts.errors) return errors(pool, opts);
  const where = ['merged_into IS NULL'];
  const values: unknown[] = [];
  if (opts.open) where.push(`status = 'open'`);
  if (opts.minScore !== undefined) {
    values.push(opts.minScore);
    where.push(`risk_score >= $${values.length}`);
  }
  values.push(opts.limit);
  const { rows } = await pool.query(
    `SELECT id, status, risk_score, risk_band, namespace, pod_name, stages, detection_count, dropped_count,
            last_event_time, reopen_count, title
       FROM incidents WHERE ${where.join(' AND ')}
      ORDER BY last_event_time DESC, id
      LIMIT $${values.length}`,
    values,
  );
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  printTable(
    rows.map((r) => ({
      id: shortId(r.id),
      status: r.reopen_count > 0 ? `${r.status} (reopened ${r.reopen_count})` : r.status,
      score: r.risk_score,
      band: r.risk_band,
      pod: `${r.namespace ?? '-'}/${r.pod_name ?? '-'}`,
      stages: (r.stages as string[]).join(','),
      detections: r.dropped_count > 0 ? `${r.detection_count} (+${r.dropped_count} capped)` : r.detection_count,
      last: r.last_event_time,
    })),
    [
      ['id', 'ID'],
      ['status', 'STATUS'],
      ['score', 'SCORE'],
      ['band', 'BAND'],
      ['pod', 'NAMESPACE/POD'],
      ['stages', 'STAGES'],
      ['detections', 'DETECTIONS'],
      ['last', 'LAST ACTIVITY (UTC)'],
    ],
  );
  const { rows: merged } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM incidents WHERE merged_into IS NOT NULL');
  if (merged[0]!.n > 0) console.log(`(${merged[0]!.n} merged incident(s) not listed: their detections moved to the incident they merged into)`);
}

/** Detections the correlator gave up on (skipped_error), newest first. */
async function errors(pool: pg.Pool, opts: IncidentsOptions): Promise<void> {
  const { rows } = await pool.query(
    `SELECT o.decided_at, o.detection_id, d.rule_id, d.score_final, e.namespace, e.pod, e.pod_uid, o.note
       FROM detection_outcomes o JOIN detections d ON d.detection_id = o.detection_id JOIN events e ON e.event_id = d.event_id
      WHERE o.outcome = 'skipped_error'
      ORDER BY o.decided_at DESC, o.detection_id
      LIMIT $1`,
    [opts.limit],
  );
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log('Detections the correlator gave up on after repeated failures (outcome skipped_error).');
  console.log('Fix the cause (see the correlator log), then `npm run correlate:rebuild -- --apply` retries them.\n');
  printTable(
    rows.map((r) => ({ ...r, pod: `${r.namespace ?? '-'}/${r.pod ?? '-'}` })),
    [
      ['decided_at', 'DECIDED (UTC)'],
      ['detection_id', 'DETECTION'],
      ['rule_id', 'RULE'],
      ['score_final', 'SCORE'],
      ['pod', 'NAMESPACE/POD'],
      ['note', 'ERROR'],
    ],
  );
}

/** Finds one incident by id prefix. Prints the problem and returns null if none or several match. */
export async function findIncident(pool: pg.Pool, prefix: string): Promise<string | null> {
  const p = prefix.toLowerCase();
  if (!PREFIX.test(p)) {
    console.error(`error: an incident id prefix needs at least ${MIN_PREFIX} characters of the id (0-9, a-f, -)`);
    return null;
  }
  const { rows } = await pool.query<{ id: string; status: string; risk_score: number; title: string; merged_into: string | null }>(
    `SELECT id, status, risk_score, title, merged_into FROM incidents WHERE id::text LIKE $1 ORDER BY id LIMIT 21`,
    [`${p}%`],
  );
  if (rows.length === 1) return rows[0]!.id;
  if (rows.length === 0) {
    console.error(`error: no incident id starts with ${p}`);
    return null;
  }
  console.error(`error: ${rows.length > 20 ? 'more than 20' : rows.length} incidents start with ${p}; give more characters:`);
  for (const r of rows.slice(0, 20)) {
    console.error(`  ${r.id}  ${r.merged_into ? 'merged' : r.status}  ${r.risk_score}  ${sanitize(r.title, 100)}`);
  }
  return null;
}

async function loadTree(pool: pg.Pool, id: string): Promise<{ nodes: RenderNode[]; rules: Map<string, RuleRef> }> {
  const { rows } = await pool.query(
    `SELECT node_id, container_id, pid, generation, parent_node_id, parent_pid, parent_missing, stub, name, cmdline,
            first_seen, detection_ids::text[] AS detection_ids
       FROM incident_processes WHERE incident_id = $1 ORDER BY node_id`,
    [id],
  );
  const nodes: RenderNode[] = rows.map((r) => ({
    nodeId: r.node_id,
    containerId: r.container_id,
    pid: r.pid,
    generation: r.generation,
    parentNodeId: r.parent_node_id,
    parentPid: r.parent_pid,
    parentMissing: r.parent_missing,
    stub: r.stub,
    name: r.name,
    cmdline: r.cmdline,
    firstSeenMs: (r.first_seen as Date).getTime(),
    detectionIds: r.detection_ids,
  }));
  const { rows: dets } = await pool.query<{ detection_id: string; rule_id: string; stage: string }>(
    `SELECT d.detection_id, d.rule_id, d.stage FROM incident_detections l JOIN detections d ON d.detection_id = l.detection_id
      WHERE l.incident_id = $1`,
    [id],
  );
  return { nodes, rules: new Map(dets.map((d) => [d.detection_id, { ruleId: d.rule_id, stage: d.stage }])) };
}

async function printTree(pool: pg.Pool, id: string, truncated: boolean): Promise<void> {
  const { nodes, rules } = await loadTree(pool, id);
  if (nodes.length === 0) {
    console.log('(no process information in the events of this incident)');
    return;
  }
  for (const line of renderTree(nodes, rules)) console.log(line);
  if (truncated) console.log('(tree truncated: only the 500 earliest processes are kept)');
  // Every observed node carries the detections of its events; all empty means the tree
  // was written before migration 009 added the column.
  if (nodes.every((n) => n.detectionIds.length === 0)) {
    console.log('(rule ids per process are missing: this tree predates migration 009; run npm run correlate:rebuild -- --apply)');
  }
}

export async function tree(pool: pg.Pool, prefix: string, json: boolean): Promise<boolean> {
  const id = await findIncident(pool, prefix);
  if (!id) return false;
  const { rows } = await pool.query('SELECT tree_truncated, merged_into FROM incidents WHERE id = $1', [id]);
  if (rows[0].merged_into) {
    console.log(`Incident ${id} was merged into ${rows[0].merged_into}; its tree is there.`);
    return true;
  }
  if (json) {
    console.log(JSON.stringify((await loadTree(pool, id)).nodes, null, 2));
    return true;
  }
  console.log(`Process tree of incident ${id} (only the processes behind its detections)\n`);
  await printTree(pool, id, rows[0].tree_truncated);
  return true;
}

export async function incident(pool: pg.Pool, prefix: string, json: boolean): Promise<boolean> {
  const id = await findIncident(pool, prefix);
  if (!id) return false;
  const { rows } = await pool.query(
    `SELECT i.*, p.first_event_time AS previous_first FROM incidents i LEFT JOIN incidents p ON p.id = i.previous_incident_id WHERE i.id = $1`,
    [id],
  );
  const inc = rows[0];
  const { rows: factors } = await pool.query(
    'SELECT position, factor_key, label, points FROM incident_risk_factors WHERE incident_id = $1 ORDER BY position',
    [id],
  );
  if (json) {
    console.log(JSON.stringify({ ...inc, risk_factors: factors, processes: (await loadTree(pool, id)).nodes }, null, 2));
    return true;
  }
  const x = inc.explanation as {
    headline: string;
    timeline: { date: string; time: string; stage: string; rule_id: string; rule_name: string; fact: string; count: number }[];
    why_it_matters: string[];
    what_to_check: string[];
    limits: string[];
  };

  console.log(`Incident ${inc.id}`);
  if (inc.merged_into) {
    console.log(`MERGED into ${inc.merged_into}: a later detection joined it to that older incident. See: npm run inspect -- incident ${shortId(inc.merged_into)}`);
    return true;
  }
  console.log(sanitize(inc.title, 200));
  console.log('');
  console.log(sanitize(inc.summary, 800));
  console.log('');
  const span = (inc.last_event_time as Date).getTime() - (inc.first_event_time as Date).getTime();
  console.log(`Status:     ${inc.status}${inc.reopen_count > 0 ? ` (reopened ${inc.reopen_count} time${inc.reopen_count === 1 ? '' : 's'})` : ''}`);
  console.log(`Pod:        ${cell(inc.namespace)}/${cell(inc.pod_name)}  (${cell(inc.workload_kind)} ${cell(inc.workload_name)}, uid ${cell(inc.pod_uid)})`);
  console.log(`Activity:   ${cell(inc.first_event_time)} to ${cell(inc.last_event_time)} UTC (${duration(span)})`);
  console.log(`Detections: ${inc.detection_count}${inc.dropped_count > 0 ? ` linked, ${inc.dropped_count} more over the cap (not linked)` : ''}`);
  if (inc.previous_incident_id) console.log(`Follows:    incident ${inc.previous_incident_id} on the same pod`);
  console.log(`Logic:      ${inc.logic_version}`);

  console.log(`\nRisk ${inc.risk_score} (${inc.risk_band})`);
  const width = Math.max(...factors.map((f) => f.factor_key.length));
  let total = 0;
  for (const f of factors) {
    total += f.points;
    const pts = f.factor_key === 'base' ? `${f.points}` : `${f.points >= 0 ? '+' : ''}${f.points}`;
    console.log(`  ${f.factor_key.padEnd(width)}  ${pts.padStart(4)}  ${sanitize(f.label, 120)}`);
  }
  console.log(`  ${'='.padEnd(width)}  ${String(total).padStart(4)}${total === inc.risk_score ? '' : `  (MISMATCH: stored score ${inc.risk_score})`}`);

  console.log('\nTimeline (UTC)');
  for (const t of x.timeline) {
    const rule = t.rule_name && t.rule_name !== t.rule_id ? `${t.rule_id} ${sanitize(t.rule_name, 60)}` : t.rule_id;
    console.log(`  ${t.date} ${t.time}  ${t.stage.replace(/_/g, ' ').padEnd(20)} ${sanitize(rule, 80)}${t.count > 1 ? ` x${t.count}` : ''}`);
    console.log(`      ${sanitize(t.fact, 200)}`);
  }

  const list = (heading: string, items: string[]) => {
    if (items.length === 0) return;
    console.log(`\n${heading}`);
    for (const i of items) console.log(`  - ${sanitize(i, 300)}`);
  };
  list('Why it matters', x.why_it_matters);
  list('What to check', x.what_to_check);
  list('Limits of this analysis', x.limits);

  console.log('\nProcess tree (only the processes behind its detections)');
  await printTree(pool, id, inc.tree_truncated);
  return true;
}
