// The web app's only database connection: role ks_web, which can touch the four auth
// tables and nothing else (no events, detections or incidents).
import 'server-only';
import pg from 'pg';
import { authSettings } from './config';
import { log } from './log';

/** Anything that can run a query: the pool or one client inside a transaction. */
export type Db = Pick<pg.PoolClient, 'query'>;
export type Pool = Db & Pick<pg.Pool, 'connect'>;

let pool: pg.Pool | null = null;

export function db(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: authSettings().WEB_DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10_000,
    });
    // Log the class and code only: driver messages can quote data.
    pool.on('error', (err: Error & { code?: string }) => log.warn({ error: `${err.name}${err.code ? ` ${err.code}` : ''}` }, 'postgres pool error'));
  }
  return pool;
}

/** Runs fn inside BEGIN/COMMIT on one client. */
export async function transaction<T>(d: Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await d.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}
