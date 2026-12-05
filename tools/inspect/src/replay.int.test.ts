// Replay against the test database (needs Postgres: docker compose up -d).
// The dry run changes nothing; --apply changes only `detections`, never `events`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileRuleSet, evaluate, type RuleSet } from '@kubeshield/detection';
import { withDatabase } from '@kubeshield/shared';
import { applyReplay, computeReplay, diffEvent, parseSince, type StoredDetection } from './replay.js';

const RULES_DIR = fileURLToPath(new URL('../../../rules/', import.meta.url));
const rulesText = readFileSync(`${RULES_DIR}detections.yaml`, 'utf8');
const PROTECTED = new Set(['payments', 'platform']);
const url = withDatabase(process.env.DATABASE_URL ?? '', 'kubeshield_test');
let pool: pg.Pool;
let since: Date;
const ids: string[] = [];

function rules(text = rulesText, suppressions = 'suppressions: []'): RuleSet {
  const r = compileRuleSet({ rules: { name: 'r', text }, suppressions: { name: 's', text: suppressions } });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.ruleSet;
}

async function storeEvent(fields: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  ids.push(id);
  const event: Record<string, unknown> = {
    event_id: id, rule: 'Read sensitive file untrusted', priority: 'Error', priority_rank: 3, output: 'x',
    namespace: 'payments', pod: 'payments-1', origin: 'runtime', workload_kind: 'Deployment', workload_name: 'payments',
    enrichment_status: 'enriched', ...fields,
  };
  await pool.query(
    `INSERT INTO events (event_id, occurred_at, received_at, rule, priority, priority_rank, output, raw, namespace, pod, proc_name,
                         file_path, origin, workload_kind, workload_name, enrichment_status, workload_privileged)
     VALUES ($1, now(), $15, $2, $3, $4, $5, '{}', $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [id, event.rule, event.priority, event.priority_rank, event.output, event.namespace, event.pod, event.proc_name ?? null,
      event.file_path ?? null, event.origin, event.workload_kind, event.workload_name, event.enrichment_status, event.workload_privileged ?? null,
      new Date(since.getTime() + ids.length)], // one millisecond apart: replay pages in (received_at, event_id) order
  );
  // Detections as the worker would have stored them with today's rules.
  for (const d of evaluate(rules(), event as never, { now: new Date(), protectedNamespaces: PROTECTED })) {
    await pool.query(
      `INSERT INTO detections (detection_id, event_id, rule_id, rule_version, category, stage, technique, score_base,
                               score_final, severity, score_breakdown, reason, suppressed, suppression_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)`,
      [randomUUID(), id, d.rule_id, d.rule_version, d.category, d.stage, d.technique, d.score_base, d.score_final,
        d.severity, JSON.stringify(d.score_breakdown), d.reason, d.suppressed, d.suppression_id],
    );
  }
  return id;
}

const snapshot = async (table: 'events' | 'detections') =>
  JSON.stringify(
    (await pool.query(`SELECT * FROM ${table} WHERE event_id = ANY($1::uuid[]) ORDER BY event_id${table === 'detections' ? ', rule_id' : ''}`, [ids])).rows,
  );

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
  // Replay scans every event received at or after `since`. Other test files share this
  // database and may leave recent events behind for a moment, so this file's events are
  // stamped with a reception time far in the future that no other test uses, and the
  // scan starts there. Leftovers from an interrupted earlier run are removed first.
  since = new Date('2100-01-01T00:00:00.000Z');
  await pool.query('DELETE FROM events WHERE received_at >= $1', [since]);
  await storeEvent({ proc_name: 'cat', file_path: '/etc/shadow' }); // KS-RT-004, 70 + 10 protected = 80
  await storeEvent({ rule: 'Terminal shell in container', priority: 'Notice', priority_rank: 5, proc_name: 'bash' }); // KS-RT-001
});
afterAll(async () => {
  await pool.query('DELETE FROM events WHERE event_id = ANY($1::uuid[])', [ids]);
  await pool.end();
});

describe('replay', () => {
  it('with unchanged rules finds nothing to change', async () => {
    const r = await computeReplay(pool, rules(), { since, protectedNamespaces: PROTECTED });
    expect(r.eventsScanned).toBe(2);
    expect(r.changes).toEqual([]);
  });

  it('a dry run reports a score change and a removed rule, and writes nothing', async () => {
    const edited = rulesText
      .replace('base_score: 70', 'base_score: 75')
      .replace(/\n {2}- id: KS-RT-001\n[\s\S]*?(?=\n {2}- id: KS-RT-002)/, '');
    const beforeEvents = await snapshot('events');
    const beforeDetections = await snapshot('detections');
    const r = await computeReplay(pool, rules(edited), { since, protectedNamespaces: PROTECTED });
    expect(r.changes.map((c) => [c.rule_id, c.kind, c.before?.score_final ?? null, c.after?.score_final ?? null])).toEqual([
      ['KS-RT-004', 'changed', 80, 85],
      ['KS-RT-001', 'removed', 50, null],
    ]);
    expect(await snapshot('events')).toBe(beforeEvents);
    expect(await snapshot('detections')).toBe(beforeDetections);
  });

  it('--rule limits the comparison to one rule', async () => {
    const edited = rulesText.replace('base_score: 70', 'base_score: 75').replace('base_score: 40\n    applies_to: runtime\n    when:\n      any:', 'base_score: 45\n    applies_to: runtime\n    when:\n      any:');
    const r = await computeReplay(pool, rules(edited), { since, rule: 'KS-RT-001', protectedNamespaces: PROTECTED });
    expect(r.changes.map((c) => [c.rule_id, c.kind])).toEqual([['KS-RT-001', 'changed']]);
  });

  it('a newly added suppression shows up as a change', async () => {
    const sup = `suppressions:
  - id: SUP-001
    rule_ids: [KS-RT-004]
    scope: { namespace: payments }
    reason: test
    created_by: test
    created_at: ${new Date().toISOString().slice(0, 10)}
    expires_at: ${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}
`;
    const r = await computeReplay(pool, rules(rulesText, sup), { since, protectedNamespaces: PROTECTED });
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ rule_id: 'KS-RT-004', kind: 'changed', after: { suppressed: true, suppression_id: 'SUP-001' } });
  });

  it('--apply changes only detections, then a second replay finds nothing', async () => {
    const edited = rulesText.replace('base_score: 70', 'base_score: 75').replace(/\n {2}- id: KS-RT-001\n[\s\S]*?(?=\n {2}- id: KS-RT-002)/, '');
    const beforeEvents = await snapshot('events');
    const r = await computeReplay(pool, rules(edited), { since, protectedNamespaces: PROTECTED });
    await applyReplay(pool, r.changes);
    expect(await snapshot('events')).toBe(beforeEvents);
    const { rows } = await pool.query('SELECT rule_id, score_base, score_final FROM detections WHERE event_id = ANY($1::uuid[]) ORDER BY rule_id', [ids]);
    expect(rows).toEqual([{ rule_id: 'KS-RT-004', score_base: 75, score_final: 85 }]);
    expect((await computeReplay(pool, rules(edited), { since, protectedNamespaces: PROTECTED })).changes).toEqual([]);
  });
});

describe('diffEvent and parseSince', () => {
  const stored = (rule_id: string, score: number): StoredDetection => ({
    detection_id: 'd', event_id: 'e', rule_id, rule_version: 1, score_final: score, severity: 'medium', suppressed: false, suppression_id: null,
  });
  const fresh = (rule_id: string, score: number) =>
    ({ rule_id, rule_version: 1, score_final: score, severity: 'medium', suppressed: false, suppression_id: null }) as never;

  it('classifies added, removed and changed; identical ones are not reported', () => {
    expect(
      diffEvent('e', [stored('A', 30), stored('B', 30), stored('C', 30)], [fresh('A', 30), fresh('B', 40), fresh('D', 30)]).map((c) => [c.rule_id, c.kind]),
    ).toEqual([
      ['B', 'changed'],
      ['C', 'removed'],
      ['D', 'added'],
    ]);
  });

  it('parses 30m, 1h and 7d, and rejects anything else', () => {
    const now = new Date('2026-12-03T12:00:00Z');
    expect(parseSince('30m', now).toISOString()).toBe('2026-12-03T11:30:00.000Z');
    expect(parseSince('1h', now).toISOString()).toBe('2026-12-03T11:00:00.000Z');
    expect(parseSince('7d', now).toISOString()).toBe('2026-11-26T12:00:00.000Z');
    expect(() => parseSince('yesterday', now)).toThrow(/--since/);
  });
});
