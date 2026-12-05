// Runs before every request (Next.js 16 "proxy", formerly middleware; Node.js runtime).
// It is a convenience, NOT the security boundary: pages and route handlers check the
// session themselves. Here:
//   - the path being requested is put in x-ks-path (overwriting any client value), so a
//     page can send a signed-out visitor to /login?next=<path>;
//   - no session cookie at all on /app/* or /change-password: redirect to /login at once;
//     on /api/* (except sign-in and theme): 401 at once.
// Security headers and the CSP are added in step 10.
import { NextResponse, type NextRequest } from 'next/server';

const PATH_HEADER = 'x-ks-path';
const SESSION_COOKIE = 'ks_session';
const OPEN_API = new Set(['/api/session:POST', '/api/theme:POST']);

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const hasCookie = Boolean(request.cookies.get(SESSION_COOKIE)?.value);

  if (!hasCookie && (pathname === '/app' || pathname.startsWith('/app/') || pathname === '/change-password')) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = `?next=${encodeURIComponent(`${pathname}${search}`)}`;
    return NextResponse.redirect(url);
  }
  if (!hasCookie && pathname.startsWith('/api/') && !OPEN_API.has(`${pathname}:${request.method}`)) {
    return NextResponse.json({ error: { code: 'unauthorized', message: 'Sign in first' } }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(PATH_HEADER, `${pathname}${search}`);
  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
