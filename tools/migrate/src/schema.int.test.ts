// Integration test for migrations 002 to 005: the database itself refuses bad
// rows, so a bug elsewhere cannot store nonsense. Runs against kubeshield_test,
// which the global test setup has already migrated.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';

// Same server as .env, but the test database (this tool does not use @kubeshield/shared).
const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://127.0.0.1:5433/postgres');
testUrl.pathname = '/kubeshield_test';
const url = testUrl.toString();
let pool: pg.Pool;
const podUid = `test-pod-${randomUUID()}`;
const fullId = 'ab'.repeat(32); // 64 hex characters
const eventIds: string[] = [];

beforeAll(() => {
  pool = new pg.Pool({ connectionString: url });
});
afterAll(async () => {
  // Remove only what this file created (detections go with their events).
  await pool.query('DELETE FROM events WHERE event_id = ANY($1::uuid[])', [eventIds]);
  await pool.query('DELETE FROM workloads WHERE pod_uid = $1', [podUid]);
  await pool.end();
});

async function insertEvent(): Promise<string> {
  const id = randomUUID();
  eventIds.push(id);
  await pool.query(
    `INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw)
     VALUES ($1, now(), 'test rule', 'Notice', 5, 'test', '{}')`,
    [id],
  );
  return id;
}

function detection(eventId: string, overrides: Record<string, unknown> = {}) {
  const d = {
    detection_id: randomUUID(),
    event_id: eventId,
    rule_id: 'KS-TEST-001',
    rule_version: 1,
    category: 'shell_execution',
    stage: 'execution',
    score_base: 40,
    score_final: 40,
    severity: 'medium',
    reason: 'test',
    suppressed: false,
    suppression_id: null,
    ...overrides,
  };
  const cols = Object.keys(d);
  return pool.query(
    `INSERT INTO detections (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(d),
  );
}

describe('migrations 002 to 005', () => {
  it('a second run applies nothing', async () => {
    expect(await migrate(url)).toEqual([]);
  });

  it('a new event gets origin runtime and enrichment_status not_applicable by default', async () => {
    const id = await insertEvent();
    const { rows } = await pool.query(
      'SELECT origin, enrichment_status, detected_at FROM events WHERE event_id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ origin: 'runtime', enrichment_status: 'not_applicable', detected_at: null });
    await expect(pool.query("UPDATE events SET origin = 'payload' WHERE event_id = $1", [id])).rejects.toThrow(
      /events_origin/,
    );
    await expect(
      pool.query("UPDATE events SET enrichment_status = 'guessed' WHERE event_id = $1", [id]),
    ).rejects.toThrow(/events_enrichment_status/);
  });

  it('workload_containers accepts only a 64-hex ID whose short form is its first 12 characters', async () => {
    await pool.query(
      `INSERT INTO workloads (pod_uid, namespace, pod_name, owner_kind, owner_name)
       VALUES ($1, 'ns', 'pod', 'Pod', 'pod')`,
      [podUid],
    );
    const add = (id: string, short: string, kind = 'app') =>
      pool.query(
        `INSERT INTO workload_containers (container_id, container_id_short, pod_uid, container_name, kind, image)
         VALUES ($1, $2, $3, 'c', $4, 'img:1')`,
        [id, short, podUid, kind],
      );
    await expect(add(`containerd://${fullId}`, 'containerd:/')).rejects.toThrow(/id_format/);
    await expect(add(fullId, 'abababababac')).rejects.toThrow(/short_matches/);
    await expect(add(fullId, fullId.slice(0, 12), 'sidecar')).rejects.toThrow(/workload_containers_kind/);
    await add(fullId, fullId.slice(0, 12));
    const { rows } = await pool.query('SELECT pod_uid FROM workload_containers WHERE container_id_short = $1', [
      fullId.slice(0, 12),
    ]);
    expect(rows).toEqual([{ pod_uid: podUid }]);
  });

  it('detections: one per event and rule, valid values only, removed with their event', async () => {
    const id = await insertEvent();
    await detection(id);
    await expect(detection(id)).rejects.toThrow(/detections_one_per_rule/);
    await expect(detection(id, { rule_id: 'B', score_final: 101 })).rejects.toThrow(/detections_scores/);
    await expect(detection(id, { rule_id: 'C', severity: 'extreme' })).rejects.toThrow(/detections_severity/);
    await expect(detection(id, { rule_id: 'D', category: 'other' })).rejects.toThrow(/detections_category/);
    await expect(detection(id, { rule_id: 'E', stage: 'reconnaissance' })).rejects.toThrow(/detections_stage/);
    await expect(detection(id, { rule_id: 'F', suppressed: true })).rejects.toThrow(/detections_suppression/);
    await detection(id, { rule_id: 'G', suppressed: true, suppression_id: 'SUP-001' });
    await expect(detection(randomUUID(), { rule_id: 'H' })).rejects.toThrow(/foreign key/);

    await pool.query('DELETE FROM events WHERE event_id = $1', [id]);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM detections WHERE event_id = $1', [id]);
    expect(rows[0].n).toBe(0);
  });

  it('emitted_violations remembers a dedupe key once', async () => {
    const key = `${podUid}|privileged|c`;
    await pool.query('INSERT INTO emitted_violations (dedupe_key, event_id) VALUES ($1, $2)', [key, randomUUID()]);
    await expect(
      pool.query('INSERT INTO emitted_violations (dedupe_key, event_id) VALUES ($1, $2)', [key, randomUUID()]),
    ).rejects.toThrow(/emitted_violations_pkey/);
    await pool.query('DELETE FROM emitted_violations WHERE dedupe_key = $1', [key]);
  });
});

describe('migrations 006 and 007 (Phase 3)', () => {
  async function incident(overrides: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    const d = {
      id, pod_uid: podUid, status: 'open', first_event_time: '2026-01-01T00:00:00Z', last_event_time: '2026-01-01T00:01:00Z',
      first_detection_id: randomUUID(), detection_count: 1, stages: ['execution'], peak_score: 50, risk_score: 50,
      risk_band: 'high', title: 't', summary: 's', explanation: '{}', logic_version: 'test', ...overrides,
    };
    const cols = Object.keys(d);
    await pool.query(`INSERT INTO incidents (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(d));
    return id;
  }
  const dropIncident = (id: string) => pool.query('DELETE FROM incidents WHERE id = $1', [id]);

  it('incidents refuse bad status, band, scores, times and a merged incident that is still open', async () => {
    await expect(incident({ status: 'pending' })).rejects.toThrow(/incidents_status/);
    await expect(incident({ risk_band: 'severe' })).rejects.toThrow(/incidents_band/);
    await expect(incident({ risk_score: 101 })).rejects.toThrow(/incidents_scores/);
    await expect(incident({ first_event_time: '2026-01-02T00:00:00Z' })).rejects.toThrow(/incidents_times/);
    const survivor = await incident();
    await expect(incident({ merged_into: survivor })).rejects.toThrow(/incidents_merged_closed/);
    await incident({ merged_into: survivor, status: 'closed' });
    await dropIncident(survivor); // cascades to the merged one
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM incidents WHERE pod_uid = $1', [podUid]);
    expect(rows[0].n).toBe(0);
  });

  it('a detection links to at most one incident; outcomes are consistent; deleting the incident re-queues it', async () => {
    const ev = await insertEvent();
    const did = randomUUID();
    await detection(ev, { detection_id: did, rule_id: 'P3' });
    const a = await incident();
    const b = await incident();
    await pool.query('INSERT INTO incident_detections (detection_id, incident_id) VALUES ($1, $2)', [did, a]);
    await expect(pool.query('INSERT INTO incident_detections (detection_id, incident_id) VALUES ($1, $2)', [did, b])).rejects.toThrow(
      /incident_detections_pkey/,
    );
    await expect(
      pool.query(`INSERT INTO detection_outcomes (detection_id, outcome, decided_at) VALUES ($1, 'linked', now())`, [did]),
    ).rejects.toThrow(/detection_outcomes_linked/);
    await expect(
      pool.query(`INSERT INTO detection_outcomes (detection_id, outcome, decided_at) VALUES ($1, 'maybe', now())`, [did]),
    ).rejects.toThrow(/detection_outcomes_outcome/);
    await pool.query(`INSERT INTO detection_outcomes (detection_id, outcome, incident_id, decided_at) VALUES ($1, 'linked', $2, now())`, [did, a]);
    await dropIncident(a);
    const left = await pool.query('SELECT count(*)::int AS n FROM detection_outcomes WHERE detection_id = $1', [did]);
    expect(left.rows[0].n).toBe(0);
    await dropIncident(b);
  });

  it('incident_processes caps command lines at 4096 characters', async () => {
    const inc = await incident();
    const row = (cmd: string, node: number) =>
      pool.query(
        `INSERT INTO incident_processes (incident_id, node_id, pid, generation, cmdline, first_seen, last_seen)
         VALUES ($1, $2, 7, 0, $3, now(), now())`,
        [inc, node, cmd],
      );
    await row('a'.repeat(4096), 1);
    await expect(row('a'.repeat(4097), 2)).rejects.toThrow(/incident_processes_cmdline_cap/);
    await dropIncident(inc);
  });
});
