// Runs once before all tests. Creates the kubeshield_test database and applies
// migrations to it, so integration tests never touch your dev data.
// Unit-only runs (KS_UNIT_ONLY=1) and machines without Postgres skip this.
import pg from 'pg';
import { migrate } from '../tools/migrate/src/migrate.js';
import { syncRolePasswords } from '../tools/migrate/src/roles.js';
import { withDatabase } from '../packages/shared/src/config.js';

export const TEST_DB = 'kubeshield_test';

export default async function setup(): Promise<(() => Promise<void>) | void> {
  const devUrl = process.env.DATABASE_URL;
  if (process.env.KS_UNIT_ONLY || !devUrl) return;

  const admin = new pg.Client({ connectionString: devUrl, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch {
    console.warn('[test setup] Postgres not reachable: integration tests will fail. Run: docker compose up -d');
    return;
  }
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEST_DB]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  await migrate(withDatabase(devUrl, TEST_DB));
  // The Phase 3 roles are server-wide; make sure they can log in with the .env passwords.
  await syncRolePasswords(devUrl);

  // Tests that create users must remove them again: compare the accounts before and after.
  const testUrl = withDatabase(devUrl, TEST_DB);
  const before = await userEmails(testUrl);
  return async () => {
    const left = (await userEmails(testUrl)).filter((e) => !before.includes(e));
    if (left.length) {
      process.exitCode = 1;
      console.error(`[test teardown] FAIL: the tests left ${left.length} user(s) behind in ${TEST_DB}`);
    }
  };
}

async function userEmails(url: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<{ email: string }>('SELECT email FROM users')).rows.map((r) => r.email);
  } finally {
    await client.end();
  }
}
