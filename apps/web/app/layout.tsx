// Root layout. Reads the ks_theme cookie on the server and puts data-theme on <html>
// before the page is sent, so the first paint is already in the right theme. With no
// cookie, data-theme is left off and tokens.css follows the system preference.
import type { Metadata } from 'next';
import { Inter, JetBrains_Mono, Space_Grotesk } from 'next/font/google';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { parseTheme, THEME_COOKIE } from '../lib/theme';
import '../styles/tokens.css';
import '../styles/globals.css';

// next/font downloads these at build time and serves them from this app: no request
// to Google at runtime, so the CSP can stay font-src 'self'.
const display = Space_Grotesk({ subsets: ['latin'], weight: ['500', '700'], variable: '--font-display', display: 'swap' });
const body = Inter({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-body', display: 'swap' });
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-mono', display: 'swap' });

export const metadata: Metadata = {
  title: { default: 'KubeShield', template: '%s · KubeShield' },
  description: 'Kubernetes runtime security: twenty alerts, one story.',
  robots: { index: false, follow: false },
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={theme ?? undefined} className={`${display.variable} ${body.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
