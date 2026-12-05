// Security headers (section 12, rule 8). The CSP follows the current Next.js guide for
// nonces (proxy generates a fresh nonce per request; Next.js puts it on its own scripts):
// no 'unsafe-inline' for scripts and no 'unsafe-eval' in production, frame-ancestors 'none',
// connect-src 'self'. Development needs 'unsafe-eval' (React's debugging) and inline styles
// (HMR), as the guide says. upgrade-insecure-requests only when the app is served over HTTPS
// (on http://127.0.0.1 it would break every request).
// Imported by proxy.ts and next.config.ts, so it must stay free of server-only code.

/** Headers every response gets, static files included (next.config.ts headers()). */
export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export function contentSecurityPolicy(nonce: string, o: { dev: boolean; https: boolean }): string {
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${o.dev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' ${o.dev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  if (o.https) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}

/** A fresh, unguessable nonce (16 random bytes, base64). */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
