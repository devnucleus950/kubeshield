// The session check every signed-in page and route handler runs ITSELF (proxy.ts only
// does a quick redirect when the cookie is missing; it is not a security boundary).
//   pages:          requirePageSession() -> redirect to /login?next=<path> when signed out,
//                   to /change-password while a password change is pending
//                   requirePageRole("admin") -> notFound() for other roles (404, not 403)
//   route handlers: apiSession(request) -> the session, or a 401 / 403 Response
import 'server-only';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import { authSettings } from '../config';
import { readCookie } from '../cookies';
import { db } from '../db';
import { errorJson } from '../http';
import { safeNext } from '../next-path';
import { requireRole, type Role } from './roles';
import { lookupSession, SESSION_COOKIE, type Session } from './session';

/** Set by proxy.ts (overwriting any client value): the path being rendered, for ?next=. */
export const PATH_HEADER = 'x-ks-path';

export async function sessionFromToken(token: string | null): Promise<Session | null> {
  return lookupSession(db(), token, { now: new Date(), idleMinutes: authSettings().SESSION_IDLE_MINUTES });
}

/** Once per request, however many components ask. */
export const currentSession = cache(async (): Promise<Session | null> => sessionFromToken((await cookies()).get(SESSION_COOKIE)?.value ?? null));

export function loginPathFor(path: string | null): string {
  return `/login?next=${encodeURIComponent(safeNext(path))}`;
}

export async function requirePageSession(opts: { allowPendingPasswordChange?: boolean } = {}): Promise<Session> {
  const s = await currentSession();
  if (!s) redirect(loginPathFor((await headers()).get(PATH_HEADER)));
  if (s.mustChangePassword && !opts.allowPendingPasswordChange) redirect('/change-password');
  return s;
}

export async function requirePageRole(min: Role): Promise<Session> {
  const s = await requirePageSession();
  if (!requireRole(s, min)) notFound();
  return s;
}

/** For route handlers: reads the cookie from the request itself (callable without Next.js). */
export async function apiSession(request: Request, opts: { allowPendingPasswordChange?: boolean } = {}): Promise<Session | Response> {
  const s = await sessionFromToken(readCookie(request.headers.get('cookie'), SESSION_COOKIE));
  if (!s) return errorJson(401, 'unauthorized', 'Sign in first');
  if (s.mustChangePassword && !opts.allowPendingPasswordChange) return errorJson(403, 'password_change_required', 'Change your password first');
  return s;
}
