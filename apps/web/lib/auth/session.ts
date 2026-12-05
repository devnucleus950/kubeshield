// Sessions: a random token in an HttpOnly cookie; only its SHA-256 is stored.
//   token  = 32 random bytes from node:crypto, base64url (43 characters)
//   cookie = ks_session=<token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<TTL>; Secure on https
// A session is valid while: the row exists, now < expires_at, now - last_seen_at <= idle
// limit, and its user is active. last_seen_at is updated at most once a minute.
import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db';
import type { Role } from './roles';

export const SESSION_COOKIE = 'ks_session';
export const TOUCH_EVERY_MS = 60_000;

export interface Session {
  id: string;
  userId: string;
  email: string;
  role: Role;
  mustChangePassword: boolean;
  expiresAt: Date;
  tokenHash: string;
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A token as the cookie may carry it: 43 base64url characters. Anything else is ignored. */
export function isTokenShape(t: string | null): t is string {
  return t !== null && /^[A-Za-z0-9_-]{43}$/.test(t);
}

export interface SessionTimes {
  expiresAt: Date;
  lastSeenAt: Date;
}

/** Pure decision: why a stored session is no longer valid, or null if it is. */
export function sessionProblem(t: SessionTimes, now: Date, idleMinutes: number): 'expired' | 'idle' | null {
  if (now.getTime() >= t.expiresAt.getTime()) return 'expired';
  if (now.getTime() - t.lastSeenAt.getTime() > idleMinutes * 60_000) return 'idle';
  return null;
}

export function shouldTouch(lastSeenAt: Date, now: Date): boolean {
  return now.getTime() - lastSeenAt.getTime() >= TOUCH_EVERY_MS;
}

export function sessionCookie(token: string, ttlSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${Math.max(0, Math.floor(ttlSeconds))}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export async function createSession(
  d: Db,
  o: { userId: string; userAgent: string | null; ip: string | null; ttlHours: number; now: Date },
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const expiresAt = new Date(o.now.getTime() + o.ttlHours * 3_600_000);
  await d.query(
    `INSERT INTO sessions (user_id, token_hash, created_at, last_seen_at, expires_at, user_agent, ip)
     VALUES ($1, $2, $3, $3, $4, $5, $6)`,
    [o.userId, hashToken(token), o.now, expiresAt, o.userAgent ? o.userAgent.slice(0, 200) : null, o.ip ? o.ip.slice(0, 64) : null],
  );
  return { token, expiresAt };
}

/**
 * Finds the session behind a cookie token and checks it. An expired or idle session is
 * deleted on sight. Returns null for anything that is not a valid, active session.
 */
export async function lookupSession(d: Db, token: string | null, o: { now: Date; idleMinutes: number }): Promise<Session | null> {
  if (!isTokenShape(token)) return null;
  const tokenHash = hashToken(token);
  const { rows } = await d.query<{
    id: string;
    user_id: string;
    expires_at: Date;
    last_seen_at: Date;
    email: string;
    role: Role;
    status: string;
    must_change_password: boolean;
  }>(
    `SELECT s.id, s.user_id, s.expires_at, s.last_seen_at, u.email, u.role, u.status, u.must_change_password
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1`,
    [tokenHash],
  );
  const r = rows[0];
  if (!r) return null;
  if (sessionProblem({ expiresAt: r.expires_at, lastSeenAt: r.last_seen_at }, o.now, o.idleMinutes)) {
    await d.query('DELETE FROM sessions WHERE id = $1', [r.id]);
    return null;
  }
  if (r.status !== 'active') return null;
  if (shouldTouch(r.last_seen_at, o.now)) {
    await d.query('UPDATE sessions SET last_seen_at = $2 WHERE id = $1', [r.id, o.now]);
  }
  return { id: r.id, userId: r.user_id, email: r.email, role: r.role, mustChangePassword: r.must_change_password, expiresAt: r.expires_at, tokenHash };
}

export async function deleteSessionByToken(d: Db, token: string | null): Promise<void> {
  if (!isTokenShape(token)) return;
  await d.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

/** "Sign out everywhere": every session of the user, optionally keeping one. Returns how many ended. */
export async function deleteUserSessions(d: Db, userId: string, keepSessionId?: string): Promise<number> {
  const r = keepSessionId
    ? await d.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [userId, keepSessionId])
    : await d.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  return r.rowCount ?? 0;
}
