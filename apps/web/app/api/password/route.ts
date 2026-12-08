// POST /api/password {current, next}: the signed-in user changes their own password.
// Also used for the forced change after a one-time password. On success: new Argon2id
// hash, must_change_password cleared, every OTHER session of the user deleted, and a
// password_change row in user_audit. A wrong current password counts as a failed
// sign-in attempt (same lockout).
import { z } from 'zod';
import { apiSession } from '../../../lib/auth/guard';
import { tooManyAttempts } from '../../../lib/auth/messages';
import { hashPassword, passwordProblem, verifyPassword } from '../../../lib/auth/password';
import { checkSignInLimit, recordAttempt, warnIfManyFailures } from '../../../lib/auth/rate-limit';
import { deleteUserSessions } from '../../../lib/auth/session';
import { authSettings, webConfig } from '../../../lib/config';
import { db, transaction } from '../../../lib/db';
import { errorJson, json } from '../../../lib/http';
import { log } from '../../../lib/log';
import { isSameOrigin } from '../../../lib/origin';
import { PEER_HEADER } from '../../../lib/peer';
import { clientAddress } from '../../../lib/client-ip';

const body = z.object({ current: z.string().min(1).max(1024), next: z.string().min(1).max(1024) }).strict();

export async function POST(request: Request): Promise<Response> {
  if (!isSameOrigin(request.headers.get('origin'), webConfig().WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  const session = await apiSession(request, { allowPendingPasswordChange: true });
  if (session instanceof Response) return session;
  let parsed;
  try {
    parsed = body.safeParse(await request.json());
  } catch {
    return errorJson(400, 'bad_request', 'Bad request');
  }
  if (!parsed.success) return errorJson(400, 'bad_request', 'Enter your current and your new password');
  const s = authSettings();
  const d = db();
  const now = new Date();

  const ip = clientAddress(request.headers.get(PEER_HEADER), request.headers.get('x-forwarded-for'), webConfig().WEB_TRUSTED_PROXIES);
  const limit = await checkSignInLimit(d, session.email, ip, { maxFailures: s.LOGIN_MAX_FAILURES, ipMaxFailures: s.LOGIN_IP_MAX_FAILURES, windowMinutes: s.LOGIN_WINDOW_MINUTES }, now);
  if (!limit.ok) return errorJson(429, 'too_many_attempts', tooManyAttempts(limit.retryMinutes));

  const { rows } = await d.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [session.userId]);
  if (!(await verifyPassword(rows[0]?.password_hash ?? null, parsed.data.current))) {
    await recordAttempt(d, { email: session.email, ip, succeeded: false, now });
    await warnIfManyFailures(d, s.LOGIN_GLOBAL_WARN_FAILURES, s.LOGIN_WINDOW_MINUTES, now);
    return errorJson(400, 'wrong_password', 'The current password is wrong');
  }
  const problem = passwordProblem(parsed.data.next);
  if (problem) return errorJson(400, 'weak_password', `The new password ${problem}`);
  if (parsed.data.next === parsed.data.current) return errorJson(400, 'same_password', 'The new password must differ from the current one');

  const hash = await hashPassword(parsed.data.next);
  const ended = await transaction(d, async (c) => {
    await c.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [session.userId, hash]);
    const n = await deleteUserSessions(c, session.userId, session.id);
    await c.query(`INSERT INTO user_audit (actor_id, action, target_id, detail) VALUES ($1, 'password_change', $1, $2)`, [
      session.userId,
      JSON.stringify({ other_sessions_ended: n }),
    ]);
    return n;
  });
  log.info({ outcome: 'password_changed', user_id: session.userId, other_sessions_ended: ended }, 'password change');
  return json({ ok: true });
}
