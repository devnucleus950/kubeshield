// The client against the REAL read API (services/api, over HTTP on a random port,
// connected as ks_api to kubeshield_test) with the kill-chain incident written by the
// real correlator: every response the screens use passes the web app's schemas.
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUrl, apiUrl, correlatorPool, insertFixture, loadFixtureFile, makeLoop } from '../../../../services/correlator/src/testdb';
import { createApp } from '../../../../services/api/src/app';
import { poolOptions } from '../../../../services/api/src/config';
import { createApiClient } from '../../lib/api-client';

const KEY = 'd4'.repeat(32);
let admin: pg.Pool;
let pool: pg.Pool;
let server: Server;
let base: string;
let incidentId: string;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: adminUrl(), max: 2 });
  pool = new pg.Pool(poolOptions(apiUrl()));
  const f = loadFixtureFile('kill-chain');
  const ins = await insertFixture(admin, f);
  const cp = correlatorPool();
  try {
    await makeLoop(cp, () => Date.parse(f.start) + 60_000).runPass();
  } finally {
    await cp.end();
  }
  incidentId = (await admin.query('SELECT id FROM incidents WHERE pod_uid = $1', [[...ins.podUids.values()][0]])).rows[0].id;
  const app = createApp({ pool, maxLimit: 200, apiKey: KEY, logger: pino({ level: 'silent' }) });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await admin.query('DELETE FROM incidents WHERE id = $1', [incidentId]);
  await pool.end();
  await admin.end();
});

describe('web schemas against the real read API', () => {
  it('stats, list and detail validate', async () => {
    const c = createApiClient({ baseUrl: base, key: KEY });
    const stats = await c.stats();
    expect(stats.incidents_total).toBeGreaterThan(0);
    const list = await c.listIncidents({ limit: 200 });
    expect(list.items.some((i) => i.id === incidentId)).toBe(true);
    const detail = await c.incident(incidentId.toUpperCase());
    expect('merged_into' in detail).toBe(false);
    if (!('merged_into' in detail)) {
      expect(detail.risk_score).toBe(100);
      expect(detail.risk_factors.map((f) => f.key)).toEqual(['base', 'stage_spread', 'progression', 'repeat', 'clamp']);
      expect(detail.process_tree.roots.length).toBeGreaterThan(0);
      expect(detail.explanation.timeline.length).toBeGreaterThan(0);
    }
  });

  it('a wrong key is a config error, an unknown id is not_found', async () => {
    const wrong = createApiClient({ baseUrl: base, key: 'e5'.repeat(32) });
    await expect(wrong.stats()).rejects.toMatchObject({ kind: 'config' });
    const c = createApiClient({ baseUrl: base, key: KEY });
    await expect(c.incident('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ kind: 'not_found' });
  });
});
