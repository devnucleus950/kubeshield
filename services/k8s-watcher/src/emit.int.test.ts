// The emitter against a fake ingest API and the real test database
// (needs Postgres: docker compose up -d; uses kubeshield_test).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '@kubeshield/shared';
import { runChecks } from './checks.js';
import { Emitter, toEvent } from './emit.js';
import { extractPod } from './extract.js';
import { testPod } from './testPods.js';

const url = withDatabase(process.env.DATABASE_URL ?? '', 'kubeshield_test');
const run = randomUUID().slice(0, 8);
let pool: pg.Pool;
const logs: Record<string, unknown>[] = [];
const logger = pino({ level: 'info' }, { write: (l: string) => void logs.push(JSON.parse(l)) });
const owner = { kind: 'Deployment', name: 'old-cache' };

// old-cache as in k8s/demo: root, :latest, no limits, default service account.
const oldCache = (n: string) =>
  extractPod(testPod({ uid: `test-emit-${run}-${n}`, name: `old-cache-${n}`, namespace: 'legacy', spec: { serviceAccountName: undefined, containers: [{ name: 'cache', image: 'busybox:latest' }] } }))!;

/** A fake ingest API: answers with the given statuses in turn (202 once they run out) and records bodies. */
function fakeIngest(statuses: number[] = []) {
  const bodies: Record<string, unknown>[][] = [];
  const fetchFn = (async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>[];
    const status = statuses.shift() ?? 202;
    if (status === 202) bodies.push(body);
    const payload = status === 202 ? { accepted: body.length, event_ids: body.map(() => randomUUID()) } : { error: { code: 'x' } };
    return new Response(JSON.stringify(payload), { status });
  }) as unknown as typeof fetch;
  return { fetchFn, bodies };
}

const emitter = (fetchFn: typeof fetch) =>
  new Emitter({ pool, logger, ingestUrl: 'http://127.0.0.1:4000', apiKey: 'w'.repeat(32), fetch: fetchFn, backoff: { minMs: 1, maxMs: 4 } });

beforeAll(() => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
});
afterAll(async () => {
  await pool.query('DELETE FROM emitted_violations WHERE dedupe_key LIKE $1', [`test-emit-${run}-%`]);
  await pool.end();
});

describe('toEvent', () => {
  it('builds a Falco-shaped event with the check name, tags and ks.* fields', () => {
    const pod = oldCache('shape');
    const v = runChecks(pod).find((x) => x.checkId === 'unpinned_image')!;
    const e = toEvent(pod, owner, v, new Date('2026-12-03T10:00:00Z'));
    expect(e.key).toBe(`${pod.uid}|unpinned_image|cache`);
    expect(e.body).toEqual({
      time: '2026-12-03T10:00:00.000Z',
      rule: 'K8S Config: Unpinned image',
      priority: 'Notice',
      output: 'Unpinned image: image busybox:latest. Deployment/old-cache in legacy (pod old-cache-shape, container cache)',
      hostname: 'kubeshield-worker',
      tags: ['k8s-config'],
      output_fields: {
        'k8s.ns.name': 'legacy',
        'k8s.pod.name': 'old-cache-shape',
        'ks.check_id': 'unpinned_image',
        'ks.pod_uid': pod.uid,
        'container.name': 'cache',
        'container.image.repository': 'busybox:latest',
        // no container.id: this test pod's container has not started (no ID in its status)
      },
    });
  });
});

describe('Emitter', () => {
  it('reports each violation once, and a restarted emitter (same database) reports nothing again', async () => {
    const pod = oldCache('once');
    const first = fakeIngest();
    const a = emitter(first.fetchFn);
    a.submit(pod, owner, runChecks(pod));
    a.submit(pod, owner, runChecks(pod)); // a pod update straight after: no second send
    await a.flush(5000);
    expect(first.bodies.flat().map((b) => b.rule).sort()).toEqual([
      'K8S Config: Default service account with token mounted',
      'K8S Config: No resource limits',
      'K8S Config: Runs as root or allows privilege escalation',
      'K8S Config: Unpinned image',
    ]);
    expect(a.stats).toMatchObject({ emitted: 4, skipped: 0 });
    const keys = await pool.query('SELECT count(*)::int AS n FROM emitted_violations WHERE dedupe_key LIKE $1', [`${pod.uid}|%`]);
    expect(keys.rows[0].n).toBe(4);

    const second = fakeIngest();
    const b = emitter(second.fetchFn); // as after a watcher restart
    b.submit(pod, owner, runChecks(pod));
    await b.flush(5000);
    expect(second.bodies).toEqual([]);
    expect(b.stats).toMatchObject({ emitted: 0, skipped: 4 });
  });

  it('retries on 503 and network errors with backoff, then sends', async () => {
    const pod = oldCache('retry');
    const ingest = fakeIngest([503, 503]);
    let failures = 1;
    const flaky = (async (u: URL, init: RequestInit) => {
      if (failures-- > 0) throw new TypeError('fetch failed: connect ECONNREFUSED 127.0.0.1:4000');
      return ingest.fetchFn(u, init);
    }) as unknown as typeof fetch;
    const e = emitter(flaky);
    e.submit(pod, owner, runChecks(pod));
    expect(await e.flush(5000)).toBe(true);
    expect(e.stats.emitted).toBe(4);
    expect(logs.filter((l) => l.msg === 'could not send violations; will retry')).toHaveLength(3);
  });

  it('drops on 400 or 403 with an error naming the checks, and does not record them', async () => {
    const pod = oldCache('reject');
    const e = emitter(fakeIngest([403]).fetchFn);
    e.submit(pod, owner, runChecks(pod));
    await e.flush(5000);
    expect(e.stats).toMatchObject({ emitted: 0, dropped: 4 });
    const err = logs.find((l) => l.msg === 'ingest rejected violation events; dropped');
    expect(err).toMatchObject({ status: 403, count: 4 });
    expect((err!.checks as string[]).sort()).toEqual(['default_sa_token', 'no_limits', 'root_or_privesc', 'unpinned_image']);
    const keys = await pool.query('SELECT 1 FROM emitted_violations WHERE dedupe_key LIKE $1', [`${pod.uid}|%`]);
    expect(keys.rowCount).toBe(0);
  });

  it('sends at most 100 events per request', async () => {
    const ingest = fakeIngest();
    const e = emitter(ingest.fetchFn);
    for (let i = 0; i < 30; i++) {
      const pod = oldCache(`many-${i}`);
      e.submit(pod, owner, runChecks(pod)); // 4 each: 120 in all
    }
    await e.flush(5000);
    const sizes = ingest.bodies.map((b) => b.length);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(120);
    expect(Math.max(...sizes)).toBe(100); // full batches, never more than 100
  });
});
