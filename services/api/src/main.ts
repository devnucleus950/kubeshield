// Starts the read API on API_HOST:API_PORT (127.0.0.1:4100 by default), connected
// as ks_api (SELECT only). Shuts down cleanly on SIGINT / SIGTERM.
// It holds no Kubernetes credentials and imports no Kubernetes client.
import pg from 'pg';
import { pino } from 'pino';
import { apiConfigSchema, loadConfigOrExit } from '@kubeshield/shared';
import { createApp } from './app.js';
import { isLoopback, poolOptions } from './config.js';
import { errorNote } from './errors.js';

const config = loadConfigOrExit(apiConfigSchema);
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'api' } });

if (!isLoopback(config.API_HOST)) {
  logger.warn(
    { host: config.API_HOST },
    'API_HOST is not a loopback address: the API is reachable from other machines. Phase 3 expects 127.0.0.1.',
  );
}

const pool = new pg.Pool(poolOptions(config.API_DATABASE_URL));
pool.on('error', (err) => logger.warn({ error: errorNote(err) }, 'postgres pool error'));

const app = createApp({ pool, maxLimit: config.API_MAX_LIMIT, apiKey: config.API_READ_KEY, logger });
const server = app.listen(config.API_PORT, config.API_HOST, () => {
  logger.info({ host: config.API_HOST, port: config.API_PORT, max_limit: config.API_MAX_LIMIT }, 'api listening (GET only)');
});
server.on('error', (err) => {
  logger.fatal({ error: errorNote(err) }, 'cannot listen (is the port in use?)');
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const force = setTimeout(() => {
    logger.warn('forcing shutdown after 10s');
    server.closeAllConnections();
  }, 10_000);
  force.unref();
  server.close(async () => {
    clearTimeout(force);
    await pool.end().catch(() => undefined);
    logger.info('shutdown complete');
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
