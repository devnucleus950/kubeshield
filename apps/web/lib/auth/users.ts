// User management for the admin page (section 9 "Users", 11, 12.11). Every change:
//   - runs in one transaction that first locks the active admins (FOR UPDATE), so two
//     admins acting at once cannot both pass the "last admin" check;
//   - writes one user_audit row with the acting admin as actor;
//   - role change and disable sign the target out everywhere.
// Rules: an admin cannot disable or demote themselves; the last active admin can be
// neither disabled nor demoted.
import 'server-only';
import { randomBytes } from 'node:crypto';
import type { Db, Pool } from '../db';
import { transaction } from '../db';
import { hashPassword } from './password';
import type { Role } from './roles';

export class UserRuleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UserRuleError';
  }
}

export interface UserView {
  id: string;
  email: string;
  role: Role;
  status: 'active' | 'disabled';
  must_change_password: boolean;
  created_at: string;
  last_login_at: string | null;
}

export async function listUsers(d: Db): Promise<UserView[]> {
  const { rows } = await d.query<{ id: string; email: string; role: Role; status: 'active' | 'disabled'; must_change_password: boolean; created_at: Date; last_login_at: Date | null }>(
    'SELECT id, email, role, status, must_change_password, created_at, last_login_at FROM users ORDER BY email',
  );
  return rows.map((r) => ({ ...r, created_at: r.created_at.toISOString(), last_login_at: r.last_login_at ? r.last_login_at.toISOString() : null }));
}

const audit = (c: Db, actor: string, action: string, target: string, detail: Record<string, unknown>) =>
  c.query('INSERT INTO user_audit (actor_id, action, target_id, detail) VALUES ($1, $2, $3, $4)', [actor, action, target, JSON.stringify(detail)]);

async function lockAdmins(c: Db): Promise<number> {
  const { rows } = await c.query<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE`);
  return rows.length;
}

async function target(c: Db, id: string): Promise<{ id: string; email: string; role: Role; status: string }> {
  const { rows } = await c.query<{ id: string; email: string; role: Role; status: string }>('SELECT id, email, role, status FROM users WHERE id = $1 FOR UPDATE', [id]);
  if (!rows[0]) throw new UserRuleError(404, 'not_found', 'No such user');
  return rows[0];
}

/** 18 random bytes, base64url (24 characters): shown once to the admin, never stored. */
export function oneTimePassword(): string {
  return randomBytes(18).toString('base64url');
}

export async function addUser(d: Pool, actorId: string, email: string, role: Role): Promise<{ id: string; oneTimePassword: string }> {
  const otp = oneTimePassword();
  const hash = await hashPassword(otp);
  return transaction(d, async (c) => {
    const exists = await c.query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (exists.rowCount) throw new UserRuleError(409, 'exists', 'A user with that email already exists');
    const { rows } = await c.query<{ id: string }>(
      'INSERT INTO users (email, password_hash, role, must_change_password) VALUES ($1, $2, $3, true) RETURNING id',
      [email, hash, role],
    );
    const id = rows[0]!.id;
    await audit(c, actorId, 'create', id, { role, via: 'admin_page', one_time_password: true });
    return { id, oneTimePassword: otp };
  });
}

export async function changeRole(d: Pool, actorId: string, id: string, role: Role): Promise<{ changed: boolean; sessionsEnded: number }> {
  return transaction(d, async (c) => {
    const admins = await lockAdmins(c);
    const t = await target(c, id);
    if (t.role === role) return { changed: false, sessionsEnded: 0 };
    if (t.id === actorId) throw new UserRuleError(409, 'self', 'You cannot change your own role');
    if (t.role === 'admin' && t.status === 'active' && admins <= 1) throw new UserRuleError(409, 'last_admin', 'This is the last active admin');
    await c.query('UPDATE users SET role = $2 WHERE id = $1', [id, role]);
    const del = await c.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    const n = del.rowCount ?? 0;
    await audit(c, actorId, 'role_change', id, { from: t.role, to: role, sessions_ended: n });
    return { changed: true, sessionsEnded: n };
  });
}

export async function setStatus(d: Pool, actorId: string, id: string, status: 'active' | 'disabled'): Promise<{ changed: boolean; sessionsEnded: number }> {
  return transaction(d, async (c) => {
    const admins = await lockAdmins(c);
    const t = await target(c, id);
    if (t.status === status) return { changed: false, sessionsEnded: 0 };
    if (status === 'disabled') {
      if (t.id === actorId) throw new UserRuleError(409, 'self', 'You cannot disable yourself');
      if (t.role === 'admin' && admins <= 1) throw new UserRuleError(409, 'last_admin', 'This is the last active admin');
    }
    await c.query('UPDATE users SET status = $2 WHERE id = $1', [id, status]);
    let n = 0;
    if (status === 'disabled') n = (await c.query('DELETE FROM sessions WHERE user_id = $1', [id])).rowCount ?? 0;
    await audit(c, actorId, status === 'disabled' ? 'disable' : 'enable', id, status === 'disabled' ? { sessions_ended: n } : {});
    return { changed: true, sessionsEnded: n };
  });
}

export async function logoutAll(d: Pool, actorId: string, id: string): Promise<number> {
  return transaction(d, async (c) => {
    await target(c, id);
    const n = (await c.query('DELETE FROM sessions WHERE user_id = $1', [id])).rowCount ?? 0;
    await audit(c, actorId, 'logout_all', id, { sessions_ended: n });
    return n;
  });
}
