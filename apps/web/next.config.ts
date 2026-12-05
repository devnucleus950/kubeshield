import type { NextConfig } from 'next';

const config: NextConfig = {
  // No "X-Powered-By: Next.js" header.
  poweredByHeader: false,
  // The app is self-contained: it never imports the other workspaces' TypeScript.
  reactStrictMode: true,
};

export default config;
