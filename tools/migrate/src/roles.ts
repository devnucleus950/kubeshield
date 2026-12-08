// Sets the passwords (and LOGIN) of the Phase 3 and 4 database roles from the connection
// URLs in .env, so no password is ever written into a migration. Runs as the admin
// user from DATABASE_URL. Never prints a password.
import pg from 'pg';

export const SERVICE_ROLES = [
  { role: 'ks_correlator', env: 'CORRELATOR_DATABASE_URL' },
  { role: 'ks_api', env: 'API_DATABASE_URL' },
  { role: 'ks_web', env: 'WEB_DATABASE_URL' }, // Phase 4: the web app's own tables only
  { role: 'ks_responder', env: 'RESPONDER_DATABASE_URL' }, // Phase 5: response requests only
] as const;

export class RoleUrlError extends Error {}

/** The password from a role's URL, checked: right user name, a generated-looking password. */
export function rolePassword(role: string, envName: string, url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RoleUrlError(`${envName} is not a valid URL`);
  }
  if (decodeURIComponent(parsed.username) !== role) throw new RoleUrlError(`${envName} must connect as ${role}`);
  const password = decodeURIComponent(parsed.password);
  // env:init generates hex; anything else must still be long and free of quotes and spaces.
  if (!/^[A-Za-z0-9._~-]{16,}$/.test(password)) {
    throw new RoleUrlError(`${envName}: the password must be at least 16 letters, digits or ._~- (npm run env:init generates one)`);
  }
  return password;
}

/** Returns the roles whose password was set. Roles whose URL is not configured are skipped. */
export async function syncRolePasswords(adminUrl: string, env: Record<string, string | undefined> = process.env): Promise<string[]> {
  const wanted = SERVICE_ROLES.filter((r) => env[r.env]).map((r) => ({ role: r.role, password: rolePassword(r.role, r.env, env[r.env]!) }));
  if (wanted.length === 0) return [];
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const set: string[] = [];
    for (const { role, password } of wanted) {
      const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (exists.rowCount === 0) continue; // migration 008 not applied yet
      // ALTER ROLE takes no bind parameters; the role name is a fixed identifier and the
      // password is validated above and quoted by the driver.
      await client.query(`ALTER ROLE ${client.escapeIdentifier(role)} LOGIN PASSWORD ${client.escapeLiteral(password)}`);
      set.push(role);
    }
    return set;
  } finally {
    await client.end();
  }
}
