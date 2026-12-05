// The read API through real HTTP requests (supertest), connected as ks_api to
// kubeshield_test. Covers every rule of section 13: GET only (405), key required
// (401, constant body), validation (400), clamped limit, 404, merged incidents,
// cursor paging, no CORS, no-store, a generic 500 with a request id, the key never
// logged, and hostile text coming back safe and literal.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pg from 'pg';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminUrl, apiUrl, correlatorPool, insertFixture, loadFixtureFile, makeLoop } from '@kubeshield/correlator/testdb';
import { createApp } from './app.js';
import { poolOptions } from './config.js';

const KEY = 'a1'.repeat(32);
const NS = `apit-${randomUUID().slice(0, 8)}`;
const UNAUTHORIZED = { error: { code: 'unauthorized', message: 'Missing or invalid API key' } };
const NOT_FOUND = { error: { code: 'not_found', message: 'Not found' } };

let admin: pg.Pool;
let pool: pg.Pool;
let logs: string[] = [];
const logger = pino(
  { level: 'info' },
  new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  }),
);
let app: ReturnType<typeof createApp>;
let realId: string;
const ids: string[] = []; // hand-made incidents in NS, newest first
let mergedId: string;
let hostileId: string;

const get = (path: string, key: string | null = KEY) => {
  const r = request(app).get(path);
  return key === null ? r : r.set('x-api-key', key);
};

async function handMade(o: { minute: number; score: number; status: string; mergedInto?: string; id?: string }): Promise<string> {
  const id = o.id ?? randomUUID();
  const t = new Date(Date.UTC(2031, 0, 1, 0, o.minute)).toISOString();
  await admin.query(
    `INSERT INTO incidents (id, pod_uid, namespace, pod_name, status, first_event_time, last_event_time, first_detection_id,
                            detection_count, stages, peak_score, risk_score, risk_band, title, summary, explanation, logic_version, merged_into)
     VALUES ($1, $2, $3, 'p', $4, $5, $5, $6, 1, '{execution}', $7, $7, 'high', $8, 'summary', $9, 'test', $10)`,
    [id, `api-test-${NS}`, NS, o.status, t, randomUUID(), o.score, `hand-made ${o.score}`, JSON.stringify({ timeline: [] }), o.mergedInto ?? null],
  );
  return id;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: adminUrl(), max: 2 });
  pool = new pg.Pool(poolOptions(apiUrl()));
  app = createApp({ pool, maxLimit: 200, apiKey: KEY, logger });

  // A real incident, written by the correlator from the kill-chain fixture.
  const f = loadFixtureFile('kill-chain');
  const ins = await insertFixture(admin, f);
  const cp = correlatorPool();
  try {
    await makeLoop(cp, () => Date.parse(f.start) + 60_000).runPass();
  } finally {
    await cp.end();
  }
  realId = (await admin.query('SELECT id FROM incidents WHERE pod_uid = $1', [[...ins.podUids.values()][0]])).rows[0].id;

  // Five in NS (two share a last_event_time, so the id breaks the tie), plus one merged.
  const specs = [
    { minute: 50, score: 100, status: 'open' },
    { minute: 40, score: 80, status: 'closed' },
    { minute: 40, score: 60, status: 'open' },
    { minute: 30, score: 30, status: 'closed' },
    { minute: 20, score: 10, status: 'closed' },
  ];
  const made = [];
  for (const s of specs) made.push({ ...s, id: await handMade(s) });
  made.sort((a, b) => b.minute - a.minute || (a.id < b.id ? 1 : -1));
  ids.push(...made.map((m) => m.id));
  mergedId = await handMade({ minute: 55, score: 90, status: 'closed', mergedInto: ids[0] });

  // Hostile text: stored raw in the tree (evidence), template-looking text in the explanation.
  const esc = String.fromCharCode(0x1b);
  const rlo = String.fromCharCode(0x202e);
  hostileId = await handMade({ minute: 1, score: 50, status: 'closed' });
  await admin.query(`UPDATE incidents SET explanation = $2 WHERE id = $1`, [hostileId, JSON.stringify({ summary: 'ran {{7*7}} literally', timeline: [] })]);
  await admin.query(
    `INSERT INTO incident_processes (incident_id, node_id, pid, generation, name, cmdline, first_seen, last_seen, detection_count)
     VALUES ($1, 1, 66, 0, $2, $3, now(), now(), 0)`,
    [hostileId, `x${esc}[2Jy`, `sh -c "${esc}[31m{{7*7}}${esc}[0m"\nwhoami${rlo}fdp.exe ${'z'.repeat(3000)}`],
  );
}, 60_000);

afterAll(async () => {
  await admin.query('DELETE FROM incidents WHERE namespace = $1', [NS]);
  await pool.end();
  await admin.end();
});

describe('GET only, no CORS, no-store', () => {
  it('every other method is 405 with Allow: GET, on every path, key or not', async () => {
    for (const method of ['post', 'put', 'patch', 'delete', 'options', 'head'] as const) {
      for (const path of ['/v1/incidents', `/v1/incidents/${realId}`, '/healthz', '/nope']) {
        const r = await request(app)[method](path).set('x-api-key', KEY);
        expect(r.status, `${method} ${path}`).toBe(405);
        expect(r.headers.allow).toBe('GET');
      }
    }
    const post = await request(app).post('/v1/incidents').send({ x: 1 });
    expect(post.status).toBe(405);
    expect(post.body).toEqual({ error: { code: 'method_not_allowed', message: 'Only GET is allowed' } });
  });

  it('no CORS headers, even for a cross-origin preflight; Cache-Control no-store everywhere', async () => {
    const responses = [
      await request(app).options('/v1/incidents').set('Origin', 'http://evil.example').set('Access-Control-Request-Method', 'GET'),
      await get('/v1/incidents').set('Origin', 'http://evil.example'),
      await request(app).get('/healthz'),
      await get('/v1/incidents', null),
      await get('/v1/incidents?limit=0'),
      await get(`/v1/incidents/${randomUUID()}`),
    ];
    for (const r of responses) {
      expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('key', () => {
  it('/healthz needs none and reveals nothing else', async () => {
    const r = await request(app).get('/healthz');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
  });

  it('missing, wrong, wrong-length or URL-supplied keys all get the same 401', async () => {
    for (const r of [
      await get('/v1/incidents', null),
      await get('/v1/incidents', 'b2'.repeat(32)),
      await get('/v1/incidents', KEY.slice(1)),
      await get('/v1/incidents', ''),
      await get(`/v1/incidents?x-api-key=${KEY}`, null),
      await get(`/v1/incidents?api_key=${KEY}`, null),
      await get(`/v1/incidents/${realId}`, null),
      await get('/v1/nothing-here', null),
    ]) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual(UNAUTHORIZED);
    }
  });

  it('the key never reaches the log, and neither does the query string', async () => {
    logs = [];
    await get(`/v1/incidents?namespace=${NS}`);
    await get(`/v1/incidents?x-api-key=${KEY}`, null);
    const all = logs.join('');
    expect(all).toContain('"path":"/v1/incidents"');
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(NS);
  });
});

describe('GET /v1/incidents', () => {
  it('newest first, merged incidents left out, with the list fields', async () => {
    const r = await get(`/v1/incidents?namespace=${NS}`);
    expect(r.status).toBe(200);
    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual([...ids, hostileId]);
    expect(r.body.items.some((i: { id: string }) => i.id === mergedId)).toBe(false);
    expect(Object.keys(r.body.items[0]).sort()).toEqual(
      ['detection_count', 'first_event_time', 'id', 'last_event_time', 'namespace', 'pod', 'previous_incident_id', 'risk_band', 'risk_score', 'stages', 'status', 'summary', 'title'],
    );
    expect(r.body.next_before).toBeNull();
    expect(r.body.limit).toBe(50);
  });

  it('filters: status, min_score', async () => {
    const open = await get(`/v1/incidents?namespace=${NS}&status=open`);
    expect(open.body.items.every((i: { status: string }) => i.status === 'open')).toBe(true);
    expect(open.body.items).toHaveLength(2);
    const high = await get(`/v1/incidents?namespace=${NS}&min_score=60`);
    expect(high.body.items.every((i: { risk_score: number }) => i.risk_score >= 60)).toBe(true);
    expect(high.body.items).toHaveLength(3);
  });

  it('cursor paging walks every item once, in order, ties broken by id', async () => {
    const seen: string[] = [];
    let before: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r = await get(`/v1/incidents?namespace=${NS}&limit=2${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((i: { id: string }) => i.id));
      before = r.body.next_before;
      if (!before) break;
    }
    expect(seen).toEqual([...ids, hostileId]);
  });

  it('an oversized limit is clamped to API_MAX_LIMIT, not an error', async () => {
    const small = createApp({ pool, maxLimit: 3, apiKey: KEY, logger });
    const r = await request(small).get(`/v1/incidents?namespace=${NS}&limit=100000`).set('x-api-key', KEY);
    expect(r.status).toBe(200);
    expect(r.body.limit).toBe(3);
    expect(r.body.items).toHaveLength(3);
    expect(r.body.next_before).not.toBeNull();
    const dflt = await request(small).get(`/v1/incidents?namespace=${NS}`).set('x-api-key', KEY);
    expect(dflt.body.limit).toBe(3);
  });

  it('bad input is a short 400 that never echoes the value', async () => {
    const evil = '<script>alert(1)</script>';
    for (const q of ['limit=0', 'limit=-5', 'limit=abc', 'min_score=101', 'status=pending', `namespace=${encodeURIComponent(evil)}`,
      'before=yesterday', `unknown=${encodeURIComponent(evil)}`, 'limit=1&limit=2', "namespace=x'%20OR%201=1--"]) {
      const r = await get(`/v1/incidents?${q}`);
      expect(r.status, q).toBe(400);
      expect(r.body.error.code).toBe('bad_request');
      expect(r.body.error.message.length).toBeLessThanOrEqual(200);
      expect(JSON.stringify(r.body)).not.toContain('script');
      expect(JSON.stringify(r.body)).not.toMatch(/stack|at .*\.ts/);
    }
  });
});

describe('GET /v1/incidents/:id', () => {
  it('everything: explanation, risk factors in order that add up, linked detections, the nested tree with flags', async () => {
    const r = await get(`/v1/incidents/${realId.toUpperCase()}`);
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b).toMatchObject({ id: realId, risk_score: 100, risk_band: 'critical', detection_count: 9, process_tree: { truncated: false } });
    expect(b.explanation.title).toBe(b.title);
    expect(b.risk_factors.map((f: { key: string }) => f.key)).toEqual(['base', 'stage_spread', 'progression', 'repeat', 'clamp']);
    expect(b.risk_factors.reduce((s: number, f: { points: number }) => s + f.points, 0)).toBe(100);
    expect(b.detections).toHaveLength(9);
    expect(Object.keys(b.detections[0]).sort()).toEqual(['detection_id', 'event_time', 'rule_id', 'score', 'severity', 'stage']);
    const times = b.detections.map((d: { event_time: string }) => d.event_time);
    expect([...times].sort()).toEqual(times);
    const [root] = b.process_tree.roots;
    expect(b.process_tree.roots).toHaveLength(1);
    expect(root).toMatchObject({ pid: 1, stub: true, name: 'sh' });
    expect(root.children).toHaveLength(1);
    expect(root.children[0]).toMatchObject({ pid: 214, stub: false, parent_missing: false });
    expect(root.children[0].children.map((c: { pid: number }) => c.pid)).toEqual([217, 218, 220, 221, 222]);
    expect(root.children[0].children[2].detection_ids).toHaveLength(1);
  });

  it('a merged incident answers with merged_into and nothing else', async () => {
    const r = await get(`/v1/incidents/${mergedId}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ id: mergedId, merged_into: ids[0] });
  });

  it('a malformed id is 400; an unknown one is 404 with a fixed body; query parameters are refused', async () => {
    for (const bad of ['123', 'not-a-uuid', `${realId}x`, "1' OR '1'='1"]) {
      const r = await get(`/v1/incidents/${encodeURIComponent(bad)}`);
      expect(r.status, bad).toBe(400);
      expect(r.body).toEqual({ error: { code: 'bad_request', message: 'id: must be a UUID' } });
    }
    const missing = await get(`/v1/incidents/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual(NOT_FOUND);
    expect((await get(`/v1/incidents/${realId}?full=1`)).status).toBe(400);
  });

  it('hostile text comes back safe, bounded and literal (drill 9, API side)', async () => {
    const r = await get(`/v1/incidents/${hostileId}`);
    expect(r.status).toBe(200);
    const node = r.body.process_tree.roots[0];
    expect(node.name).toBe('xy');
    expect(node.cmdline.startsWith('sh -c "{{7*7}}" whoamifdp.exe zzz')).toBe(true);
    expect([...node.cmdline].length).toBeLessThanOrEqual(1024);
    expect(r.body.explanation.summary).toBe('ran {{7*7}} literally');
    // Never evaluated: where the template text was, it is still there, and no "49" replaced it.
    // (Checked on the fields: ids and timestamps elsewhere in the body may contain "49".)
    expect(node.cmdline).not.toContain('49');
    expect(r.body.explanation.summary).not.toContain('49');
    // Nothing invisible or controlling anywhere in the body (JSON escapes would show as \u00xx).
    expect(r.text).not.toMatch(/\\u00[01][0-9a-f]|\\u001b|\\u202e/i);
    expect(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200b-\u200f]/.test(JSON.stringify(r.body))).toBe(false);
  });
});

describe('errors', () => {
  it('an unexpected failure is a generic 500 with a request id; the log has the id and no data', async () => {
    const failing = {
      query: () => Promise.reject(Object.assign(new Error('relation secret_table: value hunter2'), { code: 'XX000' })),
    };
    const broken = createApp({ pool: failing, maxLimit: 200, apiKey: KEY, logger });
    logs = [];
    for (const path of ['/v1/incidents', `/v1/incidents/${realId}`, '/v1/stats']) {
      const r = await request(broken).get(path).set('x-api-key', KEY);
      expect(r.status).toBe(500);
      const rid = r.headers['x-request-id']!;
      expect(rid).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.body).toEqual({ error: { code: 'internal_error', message: 'Internal server error', request_id: rid } });
      expect(r.text).not.toMatch(/hunter2|secret_table|stack|\.ts:/);
      expect(logs.some((l) => l.includes(rid) && l.includes('"error":"Error XX000"'))).toBe(true);
    }
    expect(logs.join('')).not.toMatch(/hunter2|secret_table/);
  });
});
