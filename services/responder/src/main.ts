// Starts the responder: the only KubeShield process that may change the cluster, and only
// as the kubeshield-responder identity from RESPONDER_KUBECONFIG. Stopping it stops every
// change (the emergency stop). On SIGTERM it stops claiming, finishes the request in hand
// (at most 20 s) and exits; anything left in executing is resumed safely on the next start.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { loadConfigOrExit, responderConfigSchema } from '@kubeshield/shared';
import { crashHook } from './crash-hook.js';
import { ResponderDb, responderPool } from './db.js';
import { createCluster } from './k8s.js';
import { ResponderLoop } from './loop.js';
import { ClusterGate } from './self-check.js';

export const VERSION = '0.1.0';

const config = loadConfigOrExit(responderConfigSchema);
// Synchronous and unbuffered: stopping must work even if whatever reads the log has died.
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'responder' } }, pino.destination({ dest: 1, sync: true }));
const kubeconfigFile = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)), config.RESPONDER_KUBECONFIG);

if (!existsSync(kubeconfigFile)) {
  console.error(`responder kubeconfig not found at ${kubeconfigFile}. Run: npm run k8s:responder-creds`);
  process.exit(1);
}

const pool = responderPool(config.RESPONDER_DATABASE_URL);
pool.on('error', (err) => logger.warn({ error: err.name }, 'postgres pool error'));
const db = new ResponderDb(pool, {
  requestTtlSeconds: config.RESPONSE_REQUEST_TTL_MINUTES * 60,
  approvedMaxAgeSeconds: config.RESPONSE_APPROVED_MAX_AGE_MINUTES * 60,
  staleSeconds: config.RESPONDER_STALE_EXECUTING_SECONDS,
});

const gate = new ClusterGate({
  kubeconfigFile,
  namespaces: config.RESPONSE_NAMESPACES,
  connect: createCluster,
  logger,
  onWrongIdentity: (table) => {
    logger.fatal('the cluster identity does not have exactly the expected rights; refusing to run');
    console.error(`responder: the identity in ${config.RESPONDER_KUBECONFIG} is not the narrow kubeshield-responder one:\n${table}`);
    process.exit(1);
  },
});

// Read only in tests, so the crash drill cannot be triggered by a stray setting.
const crashAfter = crashHook(process.env);

const loop = new ResponderLoop({ db, gate, namespaces: config.RESPONSE_NAMESPACES, execute: config.RESPONSE_EXECUTE, logger, crashAfter });

await gate.ready(); // a wrong identity ends the process here, before anything is claimed

// The heartbeat has its own timer, so a long request does not make us look offline.
const beat = () =>
  db.heartbeat(config.RESPONSE_EXECUTE, VERSION).catch((err: Error & { code?: unknown }) => logger.warn({ error: err.name, code: err.code }, 'heartbeat failed'));
await beat();
const heartbeat = setInterval(() => void beat(), config.RESPONDER_POLL_MS);
loop.start(config.RESPONDER_POLL_MS);
logger.info(
  { execute: config.RESPONSE_EXECUTE, namespaces: config.RESPONSE_NAMESPACES, poll_ms: config.RESPONDER_POLL_MS },
  config.RESPONSE_EXECUTE ? 'responder started: EXECUTION IS ON' : 'responder started: execution is off, approved isolations are simulated',
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down: claiming nothing new');
  clearInterval(heartbeat);
  if (!(await loop.stop(20_000))) logger.error('the request in hand did not finish in 20 s; it will be resumed on the next start');
  await Promise.race([pool.end().catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
  logger.info('shutdown complete');
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
