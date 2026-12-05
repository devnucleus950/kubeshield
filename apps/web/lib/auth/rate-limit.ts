// Brute-force limits for sign-in (section 11, step 2):
//   per email: LOGIN_MAX_FAILURES failures within LOGIN_WINDOW_MINUTES (failures before the
//              email's last successful sign-in do not count);
//   global:    LOGIN_GLOBAL_MAX_FAILURES failures within the window across ALL emails (the
//              stand-in for a per-IP cap: without a trusted proxy every local client is
//              127.0.0.1, and a forwarded-for header is whatever the client typed).
// A refused attempt is not recorded, so a lockout lasts at most one window.
import 'server-only';
import type { Db } from '../db';

/**
 * Pure: given failure times (any order), when does the lock end? null = not locked.
 * Locked while `max` or more failures are inside the window; it ends when the oldest of
 * the most recent `max` failures leaves the window.
 */
export function lockedUntil(failures: readonly Date[], max: number, windowMs: number, now: Date): Date | null {
  const inside = failures.map((d) => d.getTime()).filter((t) => t > now.getTime() - windowMs && t <= now.getTime()).sort((a, b) => b - a);
  if (inside.length < max) return null;
  return new Date(inside[max - 1]! + windowMs);
}

/** Whole minutes to wait, at least 1. */
export function minutesUntil(until: Date, now: Date): number {
  return Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
}

export interface LimitSettings {
  maxFailures: number;
  globalMaxFailures: number;
  windowMinutes: number;
}

export async function checkSignInLimit(d: Db, email: string, s: LimitSettings, now: Date): Promise<{ ok: true } | { ok: false; retryMinutes: number }> {
  const windowMs = s.windowMinutes * 60_000;
  const since = new Date(now.getTime() - windowMs);
  const mine = await d.query<{ at: Date }>(
    `SELECT at FROM login_attempts
      WHERE email = $1 AND NOT succeeded AND at > $2 AND at <= $4
        AND at > coalesce((SELECT max(at) FROM login_attempts WHERE email = $1 AND succeeded AND at <= $4), '-infinity')
      ORDER BY at DESC LIMIT $3`,
    [email, since, s.maxFailures, now],
  );
  // Both windows are bounded on BOTH sides: rows stamped after `now` (clock skew) must not
  // fill the LIMIT and hide the real ones.
  const all = await d.query<{ at: Date }>(`SELECT at FROM login_attempts WHERE NOT succeeded AND at > $1 AND at <= $3 ORDER BY at DESC LIMIT $2`, [
    since,
    s.globalMaxFailures,
    now,
  ]);
  const until = [lockedUntil(mine.rows.map((r) => r.at), s.maxFailures, windowMs, now), lockedUntil(all.rows.map((r) => r.at), s.globalMaxFailures, windowMs, now)]
    .filter((x): x is Date => x !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  return until ? { ok: false, retryMinutes: minutesUntil(until, now) } : { ok: true };
}

export async function recordAttempt(d: Db, a: { email: string; ip: string | null; succeeded: boolean; now: Date }): Promise<void> {
  await d.query('INSERT INTO login_attempts (email, ip, succeeded, at) VALUES ($1, $2, $3, $4)', [a.email.slice(0, 254), a.ip ? a.ip.slice(0, 64) : null, a.succeeded, a.now]);
}

let lastCleanup = 0;

/**
 * The "small job": at most once an hour (checked on each sign-in), delete login attempts
 * older than 30 days and sessions that are past their expiry.
 */
export async function cleanupIfDue(d: Db, now: Date, force = false): Promise<boolean> {
  if (!force && now.getTime() - lastCleanup < 3_600_000) return false;
  lastCleanup = now.getTime();
  await d.query(`DELETE FROM login_attempts WHERE at < $1`, [new Date(now.getTime() - 30 * 86_400_000)]);
  await d.query(`DELETE FROM sessions WHERE expires_at <= $1`, [now]);
  return true;
}
