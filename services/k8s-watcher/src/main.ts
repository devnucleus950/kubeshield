// Starts the k8s watcher and shuts it down cleanly on SIGINT / SIGTERM.
// It runs on your laptop with its OWN read-only kubeconfig (get, list, watch on
// pods and ReplicaSets). The worker never talks to Kubernetes; only this does.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pino } from 'pino';
import { loadConfigOrExit, watcherConfigSchema } from '@kubeshield/shared';
import { loadKubeConfig, makePodInformer, makeReplicaSetInformer, replicaSetLookup, Supervisor } from './kube.js';
import { countWorkloads } from './store.js';
import { WorkloadSync } from './sync.js';

const config = loadConfigOrExit(watcherConfigSchema);
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'k8s-watcher' } });

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const kubeconfigPath = path.resolve(REPO_ROOT, config.WATCHER_KUBECONFIG);

let kc;
try {
  kc = loadKubeConfig(kubeconfigPath);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 2 });
pool.on('error', (err) => logger.warn({ err: err.message }, 'postgres pool error'));

const replicaSets = makeReplicaSetInformer(kc);
const pods = makePodInformer(kc);
const sync = new WorkloadSync({ pool, logger, lookupReplicaSet: replicaSetLookup(replicaSets) });

pods.on('add', (pod) => sync.podChanged(pod));
pods.on('update', (pod) => sync.podChanged(pod));
pods.on('delete', (pod) => sync.podDeleted(pod));

const rsSupervisor = new Supervisor('replicasets', replicaSets, logger);
const podSupervisor = new Supervisor('pods', pods, logger);

logger.info({ kubeconfig: config.WATCHER_KUBECONFIG }, 'watcher starting');
// ReplicaSets first, so a pod's Deployment can usually be found straight away.
await rsSupervisor.start();
await podSupervisor.start();

// After the first complete list, anything still marked alive in the database
// but absent from the cluster was deleted while the watcher was off.
void Promise.all([rsSupervisor.synced, podSupervisor.synced]).then(async () => {
  const live = pods.list().map((p) => p.metadata?.uid).filter((uid): uid is string => Boolean(uid));
  const marked = await sync.reconcile(live);
  logger.info({ pods: live.length, marked_deleted: marked.length }, 'initial sync complete');
});

// One status line a minute.
const status = setInterval(() => {
  void countWorkloads(pool)
    .then((w) =>
      logger.info(
        { pods_tracked: pods.list().length, workloads_live: w.live, workloads_deleted: w.deleted, pending_writes: sync.pending },
        'status',
      ),
    )
    .catch((err: Error) => logger.warn({ err: err.message }, 'status query failed'));
}, 60_000);
status.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  setTimeout(() => {
    logger.error('forced exit after 10s');
    process.exit(1);
  }, 10_000).unref();

  clearInterval(status);
  await Promise.allSettled([podSupervisor.stop(), rsSupervisor.stop()]);
  const flushed = await sync.drain(5_000);
  if (!flushed) logger.warn({ pending_writes: sync.pending }, 'some workload writes were not flushed in 5s');
  await pool.end().catch(() => undefined);
  logger.info('shutdown complete');
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
