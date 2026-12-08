// Test support: a real ResponderDb on the test database with a fake cluster in front.
import type { ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { ResponderDb, type Limits } from './db.js';
import { ResponderLoop, type LoopDeps } from './loop.js';
import { capturingLogger, FakeCluster } from './testing.js';

export const LIMITS: Limits = { requestTtlSeconds: 1800, approvedMaxAgeSeconds: 300, staleSeconds: 60 };

export function testResponder(f: ResponseFixture, o: Partial<LoopDeps> & { limits?: Partial<Limits>; cluster?: FakeCluster | null } = {}) {
  const cluster = o.cluster === undefined ? new FakeCluster() : o.cluster;
  const { logger, lines } = capturingLogger();
  const db = new ResponderDb(f.responder, { ...LIMITS, ...o.limits });
  const loop = new ResponderLoop({
    db,
    gate: { ready: async () => cluster, report: () => {} },
    namespaces: ['payments', 'batch', 'platform', 'legacy'],
    execute: true,
    logger,
    ...o,
  });
  return { loop, db, cluster: cluster as FakeCluster, lines };
}

/** Removes rows earlier tests may have left open, so a tick works only on this test's rows. */
export async function closeLeftovers(f: ResponseFixture): Promise<void> {
  const c = await f.admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica'); // superuser: no triggers
    await c.query(`UPDATE response_requests SET status = 'cancelled' WHERE status IN ('planning', 'awaiting_approval', 'approved', 'executing')`);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}
