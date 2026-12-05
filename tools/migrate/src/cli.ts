// Command-line entry: `npm run db:migrate` from the repo root.
import { migrate } from './migrate.js';
import { syncRolePasswords } from './roles.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}
try {
  const applied = await migrate(url);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing to apply, database is up to date.');
  // Service roles: password and LOGIN from CORRELATOR_DATABASE_URL / API_DATABASE_URL / WEB_DATABASE_URL.
  const roles = await syncRolePasswords(url);
  if (roles.length) console.log(`Role passwords set from .env: ${roles.join(', ')}`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
