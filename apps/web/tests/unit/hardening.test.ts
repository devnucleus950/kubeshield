// Step 10: hardening checks that need no browser.
// - Rule 8: the proxy puts a nonce CSP and the other security headers on pages, redirects
//   and 401s; the CSP has no unsafe-inline for scripts and no unsafe-eval in production.
// - Rule 9: no dangerouslySetInnerHTML, eval or new Function anywhere in the app.
// - Section 8 rule 7 / accessibility: every text colour pairing the screens use reaches
//   4.5:1 in both themes (computed from tokens.css, so a token change re-checks itself).
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { proxy } from '../../proxy';
import { contentSecurityPolicy, STATIC_SECURITY_HEADERS } from '../../lib/security-headers';
import { read, rel, webFiles } from './web-files';

const nonceOf = (csp: string) => /'nonce-([^']+)'/.exec(csp)?.[1];

describe('security headers (rule 8)', () => {
  it('production CSP: nonce scripts with strict-dynamic, no unsafe-inline or unsafe-eval, frame-ancestors none, connect-src self', () => {
    const csp = contentSecurityPolicy('abc', { dev: false, https: false });
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).toContain("style-src 'self' 'nonce-abc'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(csp).not.toContain('upgrade-insecure-requests');
    expect(contentSecurityPolicy('abc', { dev: false, https: true })).toContain('upgrade-insecure-requests');
    expect(contentSecurityPolicy('abc', { dev: true, https: false })).toMatch(/script-src [^;]*'unsafe-eval'/);
  });

  const call = (path: string, init: { cookie?: string; method?: string } = {}) =>
    proxy(new NextRequest(`http://127.0.0.1:3000${path}`, { method: init.method ?? 'GET', headers: init.cookie ? { cookie: init.cookie } : {} }));

  it('every kind of proxy response carries the CSP and the other headers, with a fresh nonce each time', () => {
    const responses = [call('/'), call('/app/incidents'), call('/api/incidents'), call('/app/incidents', { cookie: 'ks_session=x' }), call('/login')];
    expect(responses[1]!.status).toBe(307);
    expect(responses[2]!.status).toBe(401);
    const nonces = new Set<string>();
    for (const r of responses) {
      const csp = r.headers.get('content-security-policy')!;
      expect(csp).toContain("frame-ancestors 'none'");
      nonces.add(nonceOf(csp)!);
      for (const [k, v] of Object.entries(STATIC_SECURITY_HEADERS)) expect(r.headers.get(k)).toBe(v);
    }
    expect(nonces.size).toBe(responses.length);
    expect(STATIC_SECURITY_HEADERS['Permissions-Policy']).toMatch(/camera=\(\).*microphone=\(\).*geolocation=\(\)/);
    expect(STATIC_SECURITY_HEADERS['Referrer-Policy']).toBe('same-origin');
  });

  it('the nonce is passed to Next.js in the request headers (so it marks its own scripts)', () => {
    const r = call('/', {});
    // NextResponse.next({ request: { headers } }) exposes overridden request headers as x-middleware-request-*.
    const csp = r.headers.get('content-security-policy')!;
    expect(r.headers.get('x-middleware-request-x-nonce')).toBe(nonceOf(csp));
    expect(r.headers.get('x-middleware-request-content-security-policy')).toBe(csp);
  });
});

describe('text is text (rule 9)', () => {
  it('no dangerouslySetInnerHTML, eval or new Function in the app', () => {
    const offenders: string[] = [];
    for (const f of webFiles(['.ts', '.tsx', '.mjs', '.js'])) {
      const r = rel(f);
      if (r.startsWith('tests/')) continue;
      const src = read(f);
      for (const bad of [/dangerouslySetInnerHTML/, /\beval\s*\(/, /new\s+Function\s*\(/, /\.innerHTML\s*=/]) if (bad.test(src)) offenders.push(`${r}: ${bad}`);
    }
    expect(offenders).toEqual([]);
  });
});

// ---- contrast (WCAG 2 relative luminance) ----
type RGB = [number, number, number];
const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
const lum = ([r, g, b]: RGB) => {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const ratio = (a: RGB, b: RGB) => {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (l1! + 0.05) / (l2! + 0.05);
};
const blend = (fg: RGB, alpha: number, bg: RGB): RGB => fg.map((v, i) => Math.round(v * alpha + bg[i]! * (1 - alpha))) as RGB;

function theme(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

describe('contrast of every text pairing, both themes (section 8 rule 7)', () => {
  const css = read(webFiles(['.css']).find((f) => rel(f) === 'styles/tokens.css')!);
  const themes = {
    dark: theme(css.slice(0, css.indexOf(":root[data-theme='light']"))),
    light: theme(css.slice(css.indexOf(":root[data-theme='light']"), css.indexOf('@media'))),
  };

  for (const [name, t] of Object.entries(themes)) {
    it(`${name}: text, muted, info, ok and signal-text on bg and panel; on-signal on signal; text on the highlighted row`, () => {
      const results: string[] = [];
      // --ok is text only on panels (light --ok on --bg is 4.37:1: see the test below).
      for (const fg of ['text', 'muted', 'info', 'ok', 'signal-text']) {
        for (const bg of fg === 'ok' ? ['panel'] : ['bg', 'panel']) {
          const r = ratio(hex(t[fg]!), hex(t[bg]!));
          if (r < 4.5) results.push(`--${fg} on --${bg}: ${r.toFixed(2)}`);
        }
      }
      const onSignal = ratio(hex(t['on-signal']!), hex(t.signal!));
      if (onSignal < 4.5) results.push(`--on-signal on --signal: ${onSignal.toFixed(2)}`);
      const alpha = Number(/,\s*([\d.]+)\)$/.exec(t['signal-soft']!)![1]);
      const row = blend(hex(t.signal!), alpha, hex(t.panel!));
      for (const fg of ['text', 'muted', 'signal-text']) {
        const r = ratio(hex(t[fg]!), row);
        if (r < 4.5) results.push(`--${fg} on the highlighted row: ${r.toFixed(2)}`);
      }
      expect(results).toEqual([]);
    });
  }
});

describe('--ok as a text colour', () => {
  it('appears only in the two panel places (stat tile number, users table status)', () => {
    const uses: string[] = [];
    for (const f of webFiles(['.css'])) {
      const r = rel(f);
      read(f)
        .split('\n')
        .forEach((line) => {
          if (/(^|[^-])color:\s*var\(--ok\)/.test(line)) uses.push(r);
        });
    }
    expect(uses.sort()).toEqual(['components/UsersAdmin.module.css', 'components/incidents/Incidents.module.css']);
  });
});
