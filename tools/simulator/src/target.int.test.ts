// --pod and --container-id (needs Postgres for the lookup: docker compose up -d).
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '@kubeshield/shared';
import { makeContainer } from './events.js';
import { buildPlan } from './plan.js';
import { createRng } from './rng.js';
import { findScenario } from './scenarios/index.js';
import { lookupPod, parseContainerId, parsePodRef, TargetError } from './target.js';

const url = withDatabase(process.env.DATABASE_URL ?? '', 'kubeshield_test');
const run = randomUUID().slice(0, 8);
const LIVE = `payments-${run}-live`;
const GONE = `payments-${run}-gone`;
const id = randomBytes(32).toString('hex');
let pool: pg.Pool;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 1 });
  for (const [name, deleted] of [[LIVE, false], [GONE, true]] as const) {
    await pool.query(
      `INSERT INTO workloads (pod_uid, namespace, pod_name, node_name, owner_kind, owner_name, deleted_at)
       VALUES ($1, 'payments', $2, 'kubeshield-worker', 'Deployment', 'payments', $3)`,
      [`test-target-${name}`, name, deleted ? new Date() : null],
    );
  }
  await pool.query(
    `INSERT INTO workload_containers (container_id, container_id_short, pod_uid, container_name, kind, image)
     VALUES ($1, $2, $3, 'web', 'app', 'busybox:1.38.0')`,
    [id, id.slice(0, 12), `test-target-${LIVE}`],
  );
});
afterAll(async () => {
  await pool.query('DELETE FROM workloads WHERE pod_uid LIKE $1', ['test-target-%']);
  await pool.end();
});

describe('--pod', () => {
  it('finds a live pod and returns its real container', async () => {
    expect(await lookupPod(url, `payments/${LIVE}`)).toEqual({
      namespace: 'payments',
      pod: LIVE,
      containerId: id.slice(0, 12),
      containerName: 'web',
      image: 'busybox:1.38.0',
      hostname: 'kubeshield-worker',
    });
  });

  it('refuses an unknown or deleted pod, naming the live ones and the watcher', async () => {
    await expect(lookupPod(url, `payments/${GONE}`)).rejects.toThrow(/is deleted\. Is the k8s watcher running/);
    await expect(lookupPod(url, 'payments/nope')).rejects.toThrow(new RegExp(`is unknown.*Live pods in payments: .*${LIVE}`));
  });

  it('checks the formats of --pod and --container-id', () => {
    expect(parsePodRef('payments/payments-7fbb7fc75c-t9lgz')).toEqual({ namespace: 'payments', pod: 'payments-7fbb7fc75c-t9lgz' });
    expect(() => parsePodRef('payments')).toThrow(TargetError);
    expect(() => parsePodRef("payments/x'; drop table events")).toThrow(TargetError);
    expect(parseContainerId('66F5BD5E1787')).toBe('66f5bd5e1787');
    expect(() => parseContainerId('66f5bd5e17')).toThrow(/12 hex/);
  });
});

describe('scenarios aimed at a target', () => {
  it('every shell-attack event carries the real pod, container and namespace', () => {
    const target = { pod: LIVE, containerId: 'abcdef012345', containerName: 'web', image: 'busybox:1.38.0', hostname: 'kubeshield-worker' };
    const plan = buildPlan(findScenario('shell-attack')!, { count: 1, seed: 1, namespace: 'payments', start: new Date(), target });
    for (const item of plan) {
      const f = JSON.parse(item.body).output_fields;
      expect(f).toMatchObject({
        'k8s.ns.name': 'payments',
        'k8s.pod.name': LIVE,
        'container.id': 'abcdef012345',
        'container.name': 'web',
        'container.image.repository': 'busybox:1.38.0',
      });
    }
  });

  it('--container-id alone replaces only the container ID', () => {
    const c = makeContainer(createRng(1), { containerId: 'abcdef012345' });
    expect(c.containerId).toBe('abcdef012345');
    expect(c.pod).toMatch(/^[a-z]+-/); // still a made-up pod
  });
});
