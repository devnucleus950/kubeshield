// "Only one correlator at a time": a Postgres session-level advisory lock, taken on
// a DEDICATED client held open for the life of the process. (On a pooled
// connection the lock would vanish silently when the pool recycled it.)
// Advisory locks are per database, so the dev, test and e2e databases each allow
// one correlator. The rebuild tool takes the same lock and refuses if it is held.
import pg from 'pg';
import { STATEMENT_TIMEOUT_MS } from './config.js';

/** Arbitrary constant: "KubeShield correlator". The migrate tool uses 727001. */
export const CORRELATOR_LOCK_ID = 727_003;

export const LOCK_HELD_MESSAGE =
  `another correlator (or correlate:rebuild) is already running against this database ` +
  `(advisory lock ${CORRELATOR_LOCK_ID} is held)`;

export class AdvisoryLock {
  #client: pg.Client | null = null;
  #onLost: (err: Error) => void;

  constructor(
    private readonly connectionString: string,
    onLost: (err: Error) => void = () => undefined,
  ) {
    this.#onLost = onLost;
  }

  get held(): boolean {
    return this.#client !== null;
  }

  /** True if this process now holds the lock; false if someone else does. */
  async acquire(): Promise<boolean> {
    if (this.#client) return true;
    const client = new pg.Client({ connectionString: this.connectionString, statement_timeout: STATEMENT_TIMEOUT_MS, connectionTimeoutMillis: 5000 });
    await client.connect();
    let ok = false;
    try {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [CORRELATOR_LOCK_ID]);
      ok = rows[0]?.ok === true;
    } finally {
      if (!ok) await client.end().catch(() => undefined);
    }
    if (!ok) return false;
    // If this connection dies (Postgres restarted), the lock is gone with it.
    client.on('error', (err) => {
      if (this.#client !== client) return;
      this.#client = null;
      client.end().catch(() => undefined);
      this.#onLost(err);
    });
    this.#client = client;
    return true;
  }

  async release(): Promise<void> {
    const client = this.#client;
    this.#client = null;
    if (!client) return;
    await client.query('SELECT pg_advisory_unlock($1)', [CORRELATOR_LOCK_ID]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
