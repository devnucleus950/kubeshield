// Database side of the users CLI. Connects as ks_web (the same least-privilege role as
// the web app). Every change writes a user_audit row in the same transaction; the CLI
// is the actor "nobody" (actor_id NULL: a person at the terminal).
import type pg from 'pg';
import type { Role } from './policy.js';

export class UserError extends Error {}

export interface UserRow {
  id: string;
  email: string;
  role: Role;
  status: 'active' | 'disabled';
  must_change_password: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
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

export async function createUser(pool: pg.Pool, u: { email: string; role: Role; passwordHash: string; mustChange: boolean }): Promise<string> {
  return tx(pool, async (c) => {
    const exists = await c.query('SELECT 1 FROM users WHERE email = $1', [u.email]);
    if (exists.rowCount) throw new UserError('a user with that email already exists');
    const { rows } = await c.query<{ id: string }>(
      'INSERT INTO users (email, password_hash, role, must_change_password) VALUES ($1, $2, $3, $4) RETURNING id',
      [u.email, u.passwordHash, u.role, u.mustChange],
    );
    const id = rows[0]!.id;
    await c.query(`INSERT INTO user_audit (actor_id, action, target_id, detail) VALUES (NULL, 'create', $1, $2)`, [
      id,
      JSON.stringify({ role: u.role, via: 'cli', one_time_password: u.mustChange }),
    ]);
    return id;
  });
}

export async function listUsers(pool: pg.Pool): Promise<UserRow[]> {
  const { rows } = await pool.query<UserRow>(
    'SELECT id, email, role, status, must_change_password, created_at, last_login_at FROM users ORDER BY email',
  );
  return rows;
}

/** Disables a user and signs them out everywhere. The last active admin cannot be disabled. */
export async function disableUser(pool: pg.Pool, email: string): Promise<'disabled' | 'already'> {
  return tx(pool, async (c) => {
    // Lock all active admins first, so two concurrent disables cannot both pass the check.
    await c.query(`SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE`);
    const { rows } = await c.query<{ id: string; role: Role; status: string }>('SELECT id, role, status FROM users WHERE email = $1 FOR UPDATE', [email]);
    const u = rows[0];
    if (!u) throw new UserError('no user with that email');
    if (u.status === 'disabled') return 'already';
    if (u.role === 'admin') {
      const n = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND status = 'active'`);
      if (n.rows[0]!.n <= 1) throw new UserError('this is the last active admin; create or enable another admin first');
    }
    await c.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [u.id]);
    const del = await c.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    await c.query(`INSERT INTO user_audit (actor_id, action, target_id, detail) VALUES (NULL, 'disable', $1, $2)`, [
      u.id,
      JSON.stringify({ via: 'cli', sessions_ended: del.rowCount ?? 0 }),
    ]);
    return 'disabled';
  });
}
