import type { NextConfig } from 'next';
import { STATIC_SECURITY_HEADERS } from './lib/security-headers';

const config: NextConfig = {
  // No "X-Powered-By: Next.js" header.
  poweredByHeader: false,
  // The app is self-contained: it never imports the other workspaces' TypeScript.
  reactStrictMode: true,
  // The non-CSP security headers on every response, static files included (proxy.ts adds
  // the CSP, which needs a per-request nonce, and sets these again on what it handles).
  async headers() {
    return [{ source: '/:path*', headers: Object.entries(STATIC_SECURITY_HEADERS).map(([key, value]) => ({ key, value })) }];
  },
};

export default config;
