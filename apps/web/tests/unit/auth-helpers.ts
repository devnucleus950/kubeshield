// Shared set-up for the web app's integration tests: point the app's settings at the
// test database (as ks_web), make users directly, and build requests the way a browser
// on 127.0.0.1:3000 would send them.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { resetSettingsForTests } from '../../lib/config';
import { hashPassword } from '../../lib/auth/password';

export const TEST_DB = 'kubeshield_test';
export const ORIGIN = 'http://127.0.0.1:3000';

export function withDb(url: string, name = TEST_DB): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Points the web app at kubeshield_test and resets cached settings. */
export function useTestSettings(extra: Record<string, string> = {}): void {
  process.env.WEB_DATABASE_URL = withDb(process.env.WEB_DATABASE_URL!);
  process.env.WEB_ORIGIN = ORIGIN;
  for (const [k, v] of Object.entries(extra)) process.env[k] = v;
  resetSettingsForTests();
}

export const adminPool = () => new pg.Pool({ connectionString: withDb(process.env.DATABASE_URL!), max: 2 });

export interface TestUsers {
  tag: string;
  email(name: string): string;
  make(name: string, role: 'viewer' | 'analyst' | 'admin', o?: { password?: string; status?: string; mustChange?: boolean }): Promise<string>;
  cleanup(): Promise<void>;
}

export function testUsers(admin: pg.Pool, domain: string): TestUsers {
  const tag = randomUUID().slice(0, 8);
  const email = (name: string) => `${name}-${tag}@${domain}`;
  return {
    tag,
    email,
    async make(name, role, o = {}) {
      const hash = await hashPassword(o.password ?? 'correct horse battery');
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, status, must_change_password) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [email(name), hash, role, o.status ?? 'active', o.mustChange ?? false],
      );
      return rows[0]!.id;
    },
    async cleanup() {
      const like = `%-${tag}@${domain}`;
      const ids = (await admin.query<{ id: string }>('SELECT id FROM users WHERE email LIKE $1', [like])).rows.map((r) => r.id);
      if (ids.length) {
        // Response requests (and their trail) reference users; they go first.
        const mine = `SELECT id FROM response_requests WHERE requested_by = ANY($1)`;
        await admin.query(`DELETE FROM response_audit WHERE request_id IN (${mine}) OR request_id IN (SELECT id FROM response_requests WHERE undo_of IN (${mine}))`, [ids]);
        await admin.query(`DELETE FROM response_requests WHERE undo_of IN (${mine})`, [ids]);
        await admin.query('DELETE FROM response_requests WHERE requested_by = ANY($1)', [ids]);
        await admin.query('DELETE FROM user_audit WHERE target_id = ANY($1) OR actor_id = ANY($1)', [ids]);
        await admin.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
      }
      await admin.query('DELETE FROM login_attempts WHERE email LIKE $1', [like]);
    },
  };
}

export function req(
  path: string,
  o: { method?: string; body?: unknown; cookie?: string | null; origin?: string | null; peer?: string; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { 'user-agent': 'vitest', 'x-ks-peer': o.peer ?? '127.0.0.1', ...(o.headers ?? {}) };
  if (o.origin !== null) headers.origin = o.origin ?? ORIGIN;
  if (o.cookie) headers.cookie = o.cookie;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${ORIGIN}${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body),
  });
}

/** "ks_session=<token>" from a Set-Cookie header, or null. */
export function sessionFrom(res: Response): string | null {
  const m = /ks_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '');
  return m && m[1] ? `ks_session=${m[1]}` : null;
}
