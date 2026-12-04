// Security rule 1: evidence is read-only to the Phase 3 services. Connects as each
// role and proves what it may and may not do.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUrl, apiUrl, correlatorUrl } from './testdb.js';

let correlator: pg.Client;
let api: pg.Client;
let admin: pg.Client;

beforeAll(async () => {
  correlator = new pg.Client({ connectionString: correlatorUrl() });
  api = new pg.Client({ connectionString: apiUrl() });
  admin = new pg.Client({ connectionString: adminUrl() });
  await Promise.all([correlator.connect(), api.connect(), admin.connect()]);
});
afterAll(async () => {
  await Promise.all([correlator.end(), api.end(), admin.end()]);
});

const denied = /permission denied/;

describe('ks_correlator', () => {
  it('cannot UPDATE, INSERT into or DELETE from events and detections', async () => {
    await expect(correlator.query('UPDATE events SET rule = rule WHERE false')).rejects.toThrow(denied);
    await expect(correlator.query('UPDATE detections SET score_final = score_final WHERE false')).rejects.toThrow(denied);
    await expect(correlator.query('DELETE FROM detections WHERE false')).rejects.toThrow(denied);
    await expect(
      correlator.query(`INSERT INTO events (event_id, occurred_at, rule, priority, priority_rank, output, raw) VALUES (gen_random_uuid(), now(), 'x', 'Notice', 5, 'x', '{}')`),
    ).rejects.toThrow(denied);
  });

  it('cannot touch the Phase 2 workload tables at all', async () => {
    await expect(correlator.query('SELECT 1 FROM workloads LIMIT 1')).rejects.toThrow(denied);
    await expect(correlator.query('SELECT 1 FROM emitted_violations LIMIT 1')).rejects.toThrow(denied);
  });

  it('can read the evidence and write the Phase 3 tables', async () => {
    await correlator.query('SELECT raw FROM events LIMIT 1');
    await correlator.query('SELECT reason FROM detections LIMIT 1');
    await correlator.query('BEGIN');
    try {
      await correlator.query(`INSERT INTO incidents (id, pod_uid, status, first_event_time, last_event_time, first_detection_id, detection_count,
        stages, peak_score, risk_score, risk_band, title, summary, explanation, logic_version)
        VALUES (gen_random_uuid(), 'role-test', 'open', now(), now(), gen_random_uuid(), 0, '{}', 0, 0, 'low', 't', 's', '{}', 'v')`);
      await correlator.query(`UPDATE incidents SET title = 'u' WHERE pod_uid = 'role-test'`);
      await correlator.query(`DELETE FROM incidents WHERE pod_uid = 'role-test'`);
    } finally {
      await correlator.query('ROLLBACK');
    }
  });

  it('has a 10 second statement timeout', async () => {
    expect((await correlator.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('10s');
  });

  it('is not a superuser and cannot create roles or databases', async () => {
    const { rows } = await admin.query(`SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'ks_correlator'`);
    expect(rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });
});

describe('ks_api', () => {
  it('cannot write anywhere', async () => {
    await expect(api.query('UPDATE events SET rule = rule WHERE false')).rejects.toThrow(denied);
    await expect(api.query('UPDATE detections SET score_final = score_final WHERE false')).rejects.toThrow(denied);
    await expect(api.query(`UPDATE incidents SET title = 'x' WHERE false`)).rejects.toThrow(denied);
    await expect(api.query('DELETE FROM incident_detections WHERE false')).rejects.toThrow(denied);
    await expect(
      api.query(`INSERT INTO incident_risk_factors (incident_id, position, factor_key, label, points) VALUES (gen_random_uuid(), 1, 'base', 'x', 1)`),
    ).rejects.toThrow(denied);
    await expect(api.query(`INSERT INTO detection_outcomes (detection_id, outcome, decided_at) VALUES (gen_random_uuid(), 'skipped_low', now())`)).rejects.toThrow(denied);
  });

  it('reads the incident tables, and only the columns it shows from the evidence', async () => {
    await api.query('SELECT id, title FROM incidents LIMIT 1');
    await api.query('SELECT event_id, occurred_at FROM events LIMIT 1');
    await api.query('SELECT detection_id, rule_id, stage, score_final, severity FROM detections LIMIT 1');
    await expect(api.query('SELECT raw FROM events LIMIT 1')).rejects.toThrow(denied);
    await expect(api.query('SELECT proc_cmdline FROM events LIMIT 1')).rejects.toThrow(denied);
    await expect(api.query('SELECT reason FROM detections LIMIT 1')).rejects.toThrow(denied);
    await expect(api.query('SELECT 1 FROM detection_outcomes LIMIT 1')).rejects.toThrow(denied);
  });

  it('has a 10 second statement timeout', async () => {
    expect((await api.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('10s');
  });
});
