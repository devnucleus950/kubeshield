// Starts the correlator: one per database (advisory lock), polling for detections
// without an outcome. Shuts down cleanly on SIGINT / SIGTERM: the current pass
// finishes its pod transactions, then the lock is released.
// It holds no Kubernetes credentials and imports no Kubernetes client.
import pg from 'pg';
import { pino } from 'pino';
import { correlatorConfigSchema, loadConfigOrExit } from '@kubeshield/shared';
import { groupConfig, poolOptions, resolveFromRoot } from './config.js';
import { AdvisoryLock, LOCK_HELD_MESSAGE } from './lock.js';
import { CorrelatorLoop } from './loop.js';
import { ruleNamesReloader, scoringReloader } from './reload.js';

const config = loadConfigOrExit(correlatorConfigSchema);
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'correlator' } });

const scoring = scoringReloader(resolveFromRoot(config.SCORING_FILE), logger);
if (!(await scoring.check())) {
  logger.fatal({ file: config.SCORING_FILE }, 'no valid scoring config at startup; fix the file and start again');
  process.exit(1);
}
const names = ruleNamesReloader({ rules: resolveFromRoot(config.RULES_FILE), suppressions: resolveFromRoot(config.SUPPRESSIONS_FILE) }, logger);
if (!(await names.check())) logger.warn('rule names unavailable; explanations will show rule ids until the rule files are valid');

const lock = new AdvisoryLock(config.CORRELATOR_DATABASE_URL, (err) => {
  logger.error({ error: err.name }, 'lost the database connection holding the correlator lock; pausing until it can be taken again');
});
try {
  if (!(await lock.acquire())) {
    logger.fatal(LOCK_HELD_MESSAGE);
    console.error(`correlator: ${LOCK_HELD_MESSAGE}. Exiting.`);
    process.exit(2);
  }
} catch (err) {
  logger.fatal({ error: (err as Error).name, message: (err as Error).message }, 'cannot connect to Postgres as the correlator role (is it running? did npm run db:migrate set the role password?)');
  process.exit(1);
}

const pool = new pg.Pool(poolOptions(config.CORRELATOR_DATABASE_URL));
pool.on('error', (err) => logger.warn({ error: err.name }, 'postgres pool error'));

const loop = new CorrelatorLoop({
  pool,
  config: groupConfig(config),
  batchSize: config.CORRELATOR_BATCH_SIZE,
  maxAttempts: config.CORRELATOR_MAX_ATTEMPTS,
  scoring: () => scoring.current,
  ruleNames: () => names.current,
  clock: () => Date.now(),
  logger,
});

scoring.start();
names.start();
// If the lock's connection drops, try to take the lock again every poll; never run without it.
const relock = setInterval(() => {
  if (lock.held) return;
  lock
    .acquire()
    .then((ok) => logger.info(ok ? 'correlator lock taken again; resuming' : LOCK_HELD_MESSAGE))
    .catch(() => undefined);
}, config.CORRELATOR_POLL_MS);
relock.unref();
loop.start(config.CORRELATOR_POLL_MS, () => lock.held);
logger.info(
  {
    poll_ms: config.CORRELATOR_POLL_MS,
    batch: config.CORRELATOR_BATCH_SIZE,
    quiet_s: config.INCIDENT_QUIET_SECONDS,
    min_open_score: config.INCIDENT_MIN_OPEN_SCORE,
    scoring_version: scoring.current?.version,
  },
  'correlator started (holding the lock)',
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  setTimeout(() => {
    logger.error('forced exit after 15s');
    process.exit(1);
  }, 15_000).unref();
  clearInterval(relock);
  scoring.stop();
  names.stop();
  await loop.stop();
  await lock.release();
  await pool.end().catch(() => undefined);
  logger.info('shutdown complete');
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
