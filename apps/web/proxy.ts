// Runs before every request (Next.js 16 "proxy", formerly middleware; Node.js runtime).
// It is a convenience, NOT the security boundary: pages and route handlers check the
// session themselves. Here:
//   - the path being requested is put in x-ks-path (overwriting any client value), so a
//     page can send a signed-out visitor to /login?next=<path>;
//   - no session cookie at all on /app/* or /change-password: redirect to /login at once;
//     on /api/* (except sign-in and theme): 401 at once.
//   - every response gets the Content-Security-Policy with a fresh nonce (also passed to
//     Next.js in the request headers, so it marks its own scripts) and the other headers.
import { NextResponse, type NextRequest } from 'next/server';
import { contentSecurityPolicy, newNonce, STATIC_SECURITY_HEADERS } from './lib/security-headers';

const PATH_HEADER = 'x-ks-path';
const SESSION_COOKIE = 'ks_session';
const OPEN_API = new Set(['/api/session:POST', '/api/theme:POST']);

function secure(res: NextResponse, csp: string): NextResponse {
  res.headers.set('Content-Security-Policy', csp);
  for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const nonce = newNonce();
  const csp = contentSecurityPolicy(nonce, { dev: process.env.NODE_ENV === 'development', https: (process.env.WEB_ORIGIN ?? '').startsWith('https:') });
  const hasCookie = Boolean(request.cookies.get(SESSION_COOKIE)?.value);

  if (!hasCookie && (pathname === '/app' || pathname.startsWith('/app/') || pathname === '/change-password')) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = `?next=${encodeURIComponent(`${pathname}${search}`)}`;
    return secure(NextResponse.redirect(url), csp);
  }
  if (!hasCookie && pathname.startsWith('/api/') && !OPEN_API.has(`${pathname}:${request.method}`)) {
    return secure(NextResponse.json({ error: { code: 'unauthorized', message: 'Sign in first' } }, { status: 401, headers: { 'Cache-Control': 'no-store' } }), csp);
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(PATH_HEADER, `${pathname}${search}`);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  return secure(NextResponse.next({ request: { headers: requestHeaders } }), csp);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
