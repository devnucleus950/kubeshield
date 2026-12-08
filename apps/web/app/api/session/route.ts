// POST /api/session   sign in   {email, password}
// DELETE /api/session  sign out  (this browser's session)
// Both are state changes: the Origin header must be exactly WEB_ORIGIN (403 otherwise).
// Sign-in, in order (section 11):
//   1. validate the body; lower-case the email
//   2. rate limits (per email, and per client address): refuse WITHOUT checking the password
//   3. look up the user; with no user, still run Argon2 against a dummy hash
//   4. verify; record the attempt; any failure -> the one generic message
//   5. a disabled user with the right password -> the same generic message
//   6. new random token, stored as SHA-256; the browser's previous session is deleted
//   7. cookie ks_session: HttpOnly, SameSite=Lax, Path=/, Max-Age = TTL, Secure on https
// Nothing here logs a password, token, cookie or the request body.
import { z } from 'zod';
import { authSettings, webConfig } from '../../../lib/config';
import { readCookie } from '../../../lib/cookies';
import { db } from '../../../lib/db';
import { errorJson, json } from '../../../lib/http';
import { log } from '../../../lib/log';
import { isSameOrigin } from '../../../lib/origin';
import { PEER_HEADER } from '../../../lib/peer';
import { clientAddress } from '../../../lib/client-ip';
import { SIGN_IN_FAILED, tooManyAttempts } from '../../../lib/auth/messages';
import { verifyPassword } from '../../../lib/auth/password';
import { checkSignInLimit, cleanupIfDue, recordAttempt, warnIfManyFailures } from '../../../lib/auth/rate-limit';
import {
  clearSessionCookie,
  createSession,
  deleteSessionByToken,
  lookupSession,
  SESSION_COOKIE,
  sessionCookie,
} from '../../../lib/auth/session';

const signInBody = z
  .object({
    email: z.string().min(1).max(254),
    password: z.string().min(1).max(1024),
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const cfg = webConfig();
  if (!isSameOrigin(request.headers.get('origin'), cfg.WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  const s = authSettings();
  const d = db();
  const now = new Date();

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return errorJson(400, 'bad_request', SIGN_IN_FAILED);
  }
  const parsed = signInBody.safeParse(raw);
  if (!parsed.success) return errorJson(400, 'bad_request', SIGN_IN_FAILED);
  const email = parsed.data.email.trim().toLowerCase();
  const password = parsed.data.password;
  const ip = clientAddress(request.headers.get(PEER_HEADER), request.headers.get('x-forwarded-for'), cfg.WEB_TRUSTED_PROXIES);

  await cleanupIfDue(d, now).catch(() => undefined);

  const limit = await checkSignInLimit(d, email, ip, { maxFailures: s.LOGIN_MAX_FAILURES, ipMaxFailures: s.LOGIN_IP_MAX_FAILURES, windowMinutes: s.LOGIN_WINDOW_MINUTES }, now);
  if (!limit.ok) {
    log.warn({ outcome: 'rate_limited', retry_minutes: limit.retryMinutes }, 'sign-in refused');
    return json({ error: { code: 'too_many_attempts', message: tooManyAttempts(limit.retryMinutes), retry_after_minutes: limit.retryMinutes } }, 429, {
      'Retry-After': String(limit.retryMinutes * 60),
    });
  }

  const { rows } = await d.query<{ id: string; password_hash: string; status: string; must_change_password: boolean }>(
    'SELECT id, password_hash, status, must_change_password FROM users WHERE email = $1',
    [email],
  );
  const user = rows[0] ?? null;
  const passwordOk = await verifyPassword(user ? user.password_hash : null, password);
  const succeeded = passwordOk && user !== null && user.status === 'active';
  await recordAttempt(d, { email, ip, succeeded, now });

  if (!succeeded || !user) {
    await warnIfManyFailures(d, s.LOGIN_GLOBAL_WARN_FAILURES, s.LOGIN_WINDOW_MINUTES, now);
    log.info({ outcome: 'failed' }, 'sign-in failed');
    return errorJson(401, 'sign_in_failed', SIGN_IN_FAILED);
  }

  // A new token on every sign-in: drop whatever session this browser had before.
  const previous = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
  await deleteSessionByToken(d, previous);
  const { token } = await createSession(d, {
    userId: user.id,
    userAgent: request.headers.get('user-agent'),
    ip,
    ttlHours: s.SESSION_TTL_HOURS,
    now,
  });
  await d.query('UPDATE users SET last_login_at = $2 WHERE id = $1', [user.id, now]);
  log.info({ outcome: 'signed_in', user_id: user.id }, 'sign-in');
  return json({ ok: true, next: user.must_change_password ? '/change-password' : null }, 200, {
    'Set-Cookie': sessionCookie(token, s.SESSION_TTL_HOURS * 3600, cfg.WEB_ORIGIN.startsWith('https:')),
  });
}

export async function DELETE(request: Request): Promise<Response> {
  const cfg = webConfig();
  if (!isSameOrigin(request.headers.get('origin'), cfg.WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  const token = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
  const d = db();
  const session = await lookupSession(d, token, { now: new Date(), idleMinutes: authSettings().SESSION_IDLE_MINUTES });
  // Delete the row even if it was already invalid; then say who was signed out, if anyone.
  await deleteSessionByToken(d, token);
  const secure = cfg.WEB_ORIGIN.startsWith('https:');
  if (!session) return json({ error: { code: 'unauthorized', message: 'Sign in first' } }, 401, { 'Set-Cookie': clearSessionCookie(secure) });
  log.info({ outcome: 'signed_out', user_id: session.userId }, 'sign-out');
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(secure) });
}
