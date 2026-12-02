// Integration tests for the watcher's database side: needs Postgres
// (docker compose up -d); uses kubeshield_test.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '@kubeshield/shared';
import type { ReplicaSetLookup } from './owner.js';
import { WorkloadSync } from './sync.js';
import { testPod } from './testPods.js';

const url = withDatabase(process.env.DATABASE_URL ?? '', 'kubeshield_test');
const run = randomUUID().slice(0, 8);
const uid = (n: string) => `test-sync-${run}-${n}`;
let pool: pg.Pool;

const replicaSets: ReplicaSetLookup = () => ({ owners: [{ kind: 'Deployment', name: 'payments', controller: true }] });
const logs: Record<string, unknown>[] = [];
const logger = pino({ level: 'info' }, { write: (l: string) => void logs.push(JSON.parse(l)) });
const newSync = () => new WorkloadSync({ pool, logger, lookupReplicaSet: replicaSets, ownerRetryDelayMs: 1 });
const hex = () => randomBytes(32).toString('hex');

const workload = async (n: string) =>
  (await pool.query('SELECT * FROM workloads WHERE pod_uid = $1', [uid(n)])).rows[0] as Record<string, unknown> | undefined;
const containers = async (n: string) =>
  (await pool.query('SELECT container_id_short, container_name, kind, image, privileged FROM workload_containers WHERE pod_uid = $1 ORDER BY container_name', [uid(n)])).rows;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
});
afterAll(async () => {
  await pool.query('DELETE FROM workloads WHERE pod_uid LIKE $1', [`test-sync-${run}-%`]);
  await pool.end();
});

describe('WorkloadSync', () => {
  it('stores a pod with its Deployment owner and container IDs, and refreshes it on update', async () => {
    const id = hex();
    const sync = newSync();
    sync.podChanged(
      testPod({
        uid: uid('a'),
        status: { containerStatuses: [{ name: 'web', containerID: `containerd://${id}`, image: 'x', imageID: 'y', ready: true, restartCount: 0 }] },
      }),
    );
    await sync.drain(5000);
    const first = await workload('a');
    expect(first).toMatchObject({ namespace: 'payments', owner_kind: 'Deployment', owner_name: 'payments', node_name: 'kubeshield-worker', deleted_at: null });
    expect(await containers('a')).toEqual([{ container_id_short: id.slice(0, 12), container_name: 'web', kind: 'app', image: 'busybox:1.38.0', privileged: false }]);

    const sync2 = newSync();
    sync2.podChanged(testPod({ uid: uid('a'), spec: { nodeName: 'other-node' }, status: { containerStatuses: [{ name: 'web', containerID: `containerd://${id}`, image: 'x', imageID: 'y', ready: true, restartCount: 0 }] } }));
    await sync2.drain(5000);
    const second = await workload('a');
    expect(second?.node_name).toBe('other-node');
    expect(second?.first_seen).toEqual(first?.first_seen); // first_seen kept, last_seen moves
    expect((second?.last_seen as Date).getTime()).toBeGreaterThanOrEqual((first?.last_seen as Date).getTime());
  });

  it('stores a starting container once its ID appears in a later update', async () => {
    const id = hex();
    const sync = newSync();
    sync.podChanged(testPod({ uid: uid('b'), status: {} }));
    sync.podChanged(testPod({ uid: uid('b'), status: { containerStatuses: [{ name: 'web', containerID: `containerd://${id}`, image: 'x', imageID: 'y', ready: true, restartCount: 0 }] } }));
    await sync.drain(5000);
    expect((await containers('b')).map((c) => c.container_id_short)).toEqual([id.slice(0, 12)]);
  });

  it('records a privileged init container on the pod and the container', async () => {
    const sync = newSync();
    sync.podChanged(
      testPod({
        uid: uid('c'),
        spec: { initContainers: [{ name: 'init', image: 'busybox:1.38.0', securityContext: { privileged: true } }] },
        status: { initContainerStatuses: [{ name: 'init', containerID: `containerd://${hex()}`, image: 'x', imageID: 'y', ready: false, restartCount: 0 }] },
      }),
    );
    await sync.drain(5000);
    expect((await workload('c'))?.any_privileged).toBe(true);
    expect((await containers('c')).map((c) => [c.container_name, c.kind, c.privileged])).toEqual([['init', 'init', true]]);
  });

  it('marks a deleted pod with deleted_at and keeps its rows', async () => {
    const sync = newSync();
    sync.podChanged(testPod({ uid: uid('d') }));
    sync.podDeleted(testPod({ uid: uid('d') }));
    await sync.drain(5000);
    const w = await workload('d');
    expect(w?.deleted_at).toBeInstanceOf(Date);
  });

  it('reconcile marks pods that vanished while the watcher was off, and only those', async () => {
    const sync = newSync();
    sync.podChanged(testPod({ uid: uid('alive') }));
    sync.podChanged(testPod({ uid: uid('gone') }));
    await sync.drain(5000);
    // Everything alive except 'gone' is still in the cluster (including other tests' pods).
    const live = (await pool.query<{ pod_uid: string }>('SELECT pod_uid FROM workloads WHERE deleted_at IS NULL AND pod_uid <> $1', [uid('gone')])).rows.map((r) => r.pod_uid);
    const sync2 = newSync();
    const marked = await sync2.reconcile(live);
    expect(marked).toEqual([uid('gone')]);
    expect((await workload('alive'))?.deleted_at).toBeNull();
    expect((await workload('gone'))?.deleted_at).toBeInstanceOf(Date);
  });
});
