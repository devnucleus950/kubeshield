// Pure parts of sign-in: the `next` path check (no open redirect), session timing,
// cookie flags, token shape, the lockout arithmetic, the role helper, and the copy of
// the password policy (must equal the users CLI's).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as cliPolicy from '../../../../tools/users/src/policy';
import { readCookie } from '../../lib/cookies';
import { DEFAULT_AFTER_LOGIN, safeNext } from '../../lib/next-path';
import { SIGN_IN_FAILED, tooManyAttempts } from '../../lib/auth/messages';
import { COMMON_PASSWORDS, PASSWORD_MAX, PASSWORD_MIN, passwordProblem } from '../../lib/auth/password';
import { lockedUntil, minutesUntil } from '../../lib/auth/rate-limit';
import { requireRole } from '../../lib/auth/roles';
import { clearSessionCookie, hashToken, isTokenShape, newToken, sessionCookie, sessionProblem, shouldTouch } from '../../lib/auth/session';

describe('safeNext: only local /app paths (section 12.7)', () => {
  it('keeps app paths with their query', () => {
    expect(safeNext('/app/incidents')).toBe('/app/incidents');
    expect(safeNext('/app/incidents?status=open')).toBe('/app/incidents?status=open');
    expect(safeNext('/app/incidents/2052edc6-5a2e-4a6b-8e57-ed48abb7717e/graph')).toBe('/app/incidents/2052edc6-5a2e-4a6b-8e57-ed48abb7717e/graph');
  });

  it('refuses every other host or trick', () => {
    for (const bad of [
      '//evil.example',
      'https://evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/%2F%2Fevil.example',
      '/%5Cevil.example',
      'http:evil.example',
      'javascript:alert(1)',
      '/app/../login',
      '/login',
      '/api/session',
      '/',
      '',
      ' /app/incidents',
      '/app\n/incidents',
      '/app/%0aincidents',
      '%2F%2Fevil.example',
      `/app/${'x'.repeat(600)}`,
      null,
      undefined,
    ]) {
      expect(safeNext(bad as string), String(bad)).toBe(DEFAULT_AFTER_LOGIN);
    }
  });
});

describe('sessions (pure)', () => {
  const now = new Date('2030-01-01T12:00:00Z');
  const at = (minAgo: number) => new Date(now.getTime() - minAgo * 60_000);

  it('valid, expired (absolute) and idle', () => {
    expect(sessionProblem({ expiresAt: at(-60), lastSeenAt: at(5) }, now, 120)).toBeNull();
    expect(sessionProblem({ expiresAt: at(0), lastSeenAt: at(0) }, now, 120)).toBe('expired');
    expect(sessionProblem({ expiresAt: at(-60), lastSeenAt: at(121) }, now, 120)).toBe('idle');
    expect(sessionProblem({ expiresAt: at(-60), lastSeenAt: at(120) }, now, 120)).toBeNull();
  });

  it('last_seen_at is updated at most once a minute', () => {
    expect(shouldTouch(new Date(now.getTime() - 59_999), now)).toBe(false);
    expect(shouldTouch(new Date(now.getTime() - 60_000), now)).toBe(true);
  });

  it('tokens: 32 random bytes, base64url; only the SHA-256 is stored', () => {
    const t = newToken();
    expect(Buffer.from(t, 'base64url')).toHaveLength(32);
    expect(isTokenShape(t)).toBe(true);
    expect(newToken()).not.toBe(t);
    expect(hashToken(t)).toBe(createHash('sha256').update(t).digest('hex'));
    for (const bad of [null, '', 'x', `${t}=`, `${t.slice(0, 42)}!`]) expect(isTokenShape(bad)).toBe(false);
  });

  it('cookie flags: HttpOnly, SameSite=Lax, Path=/, Max-Age = TTL, Secure only on https', () => {
    const c = sessionCookie('tok', 12 * 3600, false);
    expect(c).toBe('ks_session=tok; Path=/; Max-Age=43200; HttpOnly; SameSite=Lax');
    expect(sessionCookie('tok', 60, true)).toMatch(/; Secure$/);
    expect(clearSessionCookie(false)).toBe('ks_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
  });

  it('readCookie finds one cookie among many', () => {
    expect(readCookie('a=1; ks_session=abc; b=2', 'ks_session')).toBe('abc');
    expect(readCookie('ks_session=', 'ks_session')).toBeNull();
    expect(readCookie(null, 'ks_session')).toBeNull();
    expect(readCookie('xks_session=abc', 'ks_session')).toBeNull();
  });
});

describe('lockout arithmetic', () => {
  const now = new Date('2030-01-01T12:00:00Z');
  const ago = (s: number) => new Date(now.getTime() - s * 1000);
  const W = 15 * 60_000;

  it('locked from the 5th failure inside the window until the oldest of the last 5 leaves it', () => {
    expect(lockedUntil([ago(10), ago(20), ago(30), ago(40)], 5, W, now)).toBeNull();
    const until = lockedUntil([ago(10), ago(20), ago(30), ago(40), ago(50)], 5, W, now);
    expect(until!.getTime()).toBe(ago(50).getTime() + W);
    expect(minutesUntil(until!, now)).toBe(15);
  });

  it('failures outside the window do not count', () => {
    expect(lockedUntil([ago(10), ago(20), ago(30), ago(40), ago(901)], 5, W, now)).toBeNull();
  });

  it('minutes are rounded up, at least 1', () => {
    expect(minutesUntil(new Date(now.getTime() + 1000), now)).toBe(1);
    expect(minutesUntil(new Date(now.getTime() + 61_000), now)).toBe(2);
    expect(minutesUntil(now, now)).toBe(1);
  });

  it('messages', () => {
    expect(SIGN_IN_FAILED).toBe('Email or password is wrong');
    expect(tooManyAttempts(15)).toBe('Too many attempts. Try again in 15 minutes.');
    expect(tooManyAttempts(1)).toBe('Too many attempts. Try again in 1 minute.');
  });
});

describe('requireRole', () => {
  it('viewer < analyst < admin; no session never passes', () => {
    expect(requireRole({ role: 'admin' }, 'admin')).toBe(true);
    expect(requireRole({ role: 'analyst' }, 'admin')).toBe(false);
    expect(requireRole({ role: 'viewer' }, 'admin')).toBe(false);
    expect(requireRole({ role: 'viewer' }, 'viewer')).toBe(true);
    expect(requireRole({ role: 'analyst' }, 'analyst')).toBe(true);
    expect(requireRole({ role: 'viewer' }, 'analyst')).toBe(false);
    expect(requireRole(null, 'viewer')).toBe(false);
    expect(requireRole(undefined, 'viewer')).toBe(false);
    expect(requireRole({ role: 'root' as never }, 'viewer')).toBe(false);
  });
});

describe('password policy copy', () => {
  it('is identical to the users CLI policy', () => {
    expect(COMMON_PASSWORDS).toEqual(cliPolicy.COMMON_PASSWORDS);
    expect(PASSWORD_MIN).toBe(cliPolicy.PASSWORD_MIN);
    expect(PASSWORD_MAX).toBe(cliPolicy.PASSWORD_MAX);
    for (const p of ['short', 'x'.repeat(129), 'PASSWORD1234', 'a fine password'])
      expect(passwordProblem(p)).toBe(cliPolicy.passwordProblem(p));
  });
});
