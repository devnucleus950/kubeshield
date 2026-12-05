// Every test gets a page that records Content-Security-Policy violations, console errors,
// failed page scripts and every request the browser makes. After each test: no CSP
// violation, no request to the read API's port, nothing outside the app's origin.
import { expect, test as base, type Browser, type Page } from '@playwright/test';

export const WEB = process.env.E2E_WEB ?? 'http://127.0.0.1:3100';
export const API_PORT = process.env.E2E_API_PORT ?? '4113';
export const PASSWORD = process.env.E2E_PASSWORD ?? '';
export const USERS = {
  admin: process.env.E2E_ADMIN ?? '',
  viewer: process.env.E2E_VIEWER ?? '',
  viewer2: process.env.E2E_VIEWER2 ?? '',
  locked: process.env.E2E_LOCKED ?? '',
};
export const KC_ID = process.env.E2E_KC_ID ?? '';
export const HOSTILE_ID = process.env.E2E_HOSTILE_ID ?? '';

export interface Watch {
  csp: string[];
  errors: string[];
  requests: string[];
  /** Console errors that are expected in this test (e.g. a deliberate 404). */
  allow: RegExp[];
}

export async function watch(page: Page): Promise<Watch> {
  const w: Watch = { csp: [], errors: [], requests: [], allow: [] };
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      // eslint-disable-next-line no-console
      console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (m.text().startsWith('CSP violation')) w.csp.push(m.text());
    else w.errors.push(m.text());
  });
  page.on('pageerror', (e) => w.errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => w.requests.push(r.url()));
  return w;
}

export function checkWatch(w: Watch) {
  expect(w.csp, 'CSP violations').toEqual([]);
  expect(w.requests.filter((u) => u.includes(`:${API_PORT}`)), 'requests to the read API').toEqual([]);
  expect(w.requests.filter((u) => !u.startsWith(WEB) && !u.startsWith('data:') && !u.startsWith('blob:')), 'requests outside the app').toEqual([]);
  expect(w.errors.filter((e) => !w.allow.some((a) => a.test(e))), 'console errors').toEqual([]);
}

export const test = base.extend<{ w: Watch }>({
  w: async ({ page }, use) => {
    const w = await watch(page);
    await use(w);
    checkWatch(w);
  },
});
export { expect };

export async function signIn(page: Page, email: string, password = PASSWORD, next?: string) {
  await page.goto(next ? `/login?next=${encodeURIComponent(next)}` : '/login');
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('button[type=submit]');
}

/** A fresh context signed in as `email`, with the given theme cookie. */
export async function contextAs(browser: Browser, email: string, theme?: 'dark' | 'light') {
  const ctx = await browser.newContext();
  if (theme) await ctx.addCookies([{ name: 'ks_theme', value: theme, url: WEB }]);
  const page = await ctx.newPage();
  const w = await watch(page);
  await signIn(page, email);
  await page.waitForURL(/\/app\//);
  return { ctx, page, w };
}
