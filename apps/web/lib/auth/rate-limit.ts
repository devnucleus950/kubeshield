// Brute-force limits for sign-in:
//   per email:   LOGIN_MAX_FAILURES failures within LOGIN_WINDOW_MINUTES (failures before
//                the email's last successful sign-in do not count);
//   per address: LOGIN_IP_MAX_FAILURES failures within the window from one client address,
//                whatever the emails (a success does not reset it, or one good account
//                would reset the count for guessing others);
//   all emails:  LOGIN_GLOBAL_WARN_FAILURES only logs a warning. It never refuses anyone,
//                so one person cannot lock everybody out.
// A refused attempt is not recorded, so a lockout lasts at most one window.
import 'server-only';
import type { Db } from '../db';
import { log } from '../log';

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
  ipMaxFailures: number;
  windowMinutes: number;
}

export async function checkSignInLimit(d: Db, email: string, ip: string, s: LimitSettings, now: Date): Promise<{ ok: true } | { ok: false; retryMinutes: number }> {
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
  const address = await d.query<{ at: Date }>(
    `SELECT at FROM login_attempts WHERE ip = $1 AND NOT succeeded AND at > $2 AND at <= $4 ORDER BY at DESC LIMIT $3`,
    [ip.slice(0, 64), since, s.ipMaxFailures, now],
  );
  const until = [lockedUntil(mine.rows.map((r) => r.at), s.maxFailures, windowMs, now), lockedUntil(address.rows.map((r) => r.at), s.ipMaxFailures, windowMs, now)]
    .filter((x): x is Date => x !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  return until ? { ok: false, retryMinutes: minutesUntil(until, now) } : { ok: true };
}

/** After a failure: say so loudly when failures across all emails reach the threshold. */
export async function warnIfManyFailures(d: Db, threshold: number, windowMinutes: number, now: Date): Promise<void> {
  const { rows } = await d.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded AND at > $1 AND at <= $2',
    [new Date(now.getTime() - windowMinutes * 60_000), now],
  );
  const n = rows[0]?.n ?? 0;
  if (n >= threshold) {
    log.warn({ outcome: 'many_failed_sign_ins', failures: n, window_minutes: windowMinutes, threshold }, 'WARNING: many failed sign-ins across all emails (nobody is blocked by this)');
  }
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
