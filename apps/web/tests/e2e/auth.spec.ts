// Sign-in, sign-out and the drills of section 13 that need a browser or raw HTTP:
// 1 lockout (and recovery after the window), 3 cookie reuse after sign-out,
// 5 foreign Origin, 6 ?next=//evil.example.
import { expect, request as pwRequest } from '@playwright/test';
import { PASSWORD, USERS, WEB, signIn, test } from './fixtures';

const WINDOW_MIN = Number(process.env.E2E_LOGIN_WINDOW_MINUTES ?? '1');

test('sign in lands on the incidents list; sign out ends the session', async ({ page }) => {
  await signIn(page, USERS.viewer);
  await expect(page).toHaveURL(/\/app\/incidents$/);
  await expect(page.getByTestId('live-status')).toContainText('live');
  await page.getByRole('button', { name: 'sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto('/app/incidents');
  await expect(page).toHaveURL(/\/login\?next=%2Fapp%2Fincidents/);
});

test('drill 3: a copied session cookie is useless after sign-out', async ({ page, context }) => {
  await signIn(page, USERS.viewer);
  await expect(page).toHaveURL(/\/app\/incidents$/);
  const cookie = (await context.cookies()).find((c) => c.name === 'ks_session')!;
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe('Lax');
  await page.getByRole('button', { name: 'sign out' }).click();
  await page.waitForURL(/\/login$/);
  const api = await pwRequest.newContext({ baseURL: WEB, extraHTTPHeaders: { cookie: `ks_session=${cookie.value}` } });
  expect((await api.get('/api/incidents')).status()).toBe(401);
  const pageRes = await api.get('/app/incidents', { maxRedirects: 0 });
  expect(pageRes.status()).toBe(307);
  expect(pageRes.headers().location).toBe('/login?next=%2Fapp%2Fincidents');
  await api.dispose();
});

test('drill 6: ?next=//evil.example lands on /app/incidents', async ({ page, w }) => {
  await signIn(page, USERS.viewer, PASSWORD, '//evil.example');
  await expect(page).toHaveURL(`${WEB}/app/incidents`);
  // The /login?next=%2F%2Fevil.example URL itself names it; what matters is that no request went there.
  expect(w.requests.filter((u) => new URL(u).hostname.endsWith('evil.example'))).toEqual([]);
});

test('drill 5: a foreign Origin is refused with 403 on sign-in and on the admin API', async () => {
  const api = await pwRequest.newContext({ baseURL: WEB });
  const signin = await api.post('/api/session', { headers: { origin: 'https://evil.example' }, data: { email: USERS.admin, password: PASSWORD } });
  expect(signin.status()).toBe(403);
  // A real admin session, but the request comes from another origin.
  const ok = await api.post('/api/session', { headers: { origin: WEB }, data: { email: USERS.admin, password: PASSWORD } });
  expect(ok.status()).toBe(200);
  const add = await api.post('/api/admin/users', { headers: { origin: 'https://evil.example' }, data: { email: 'evil@e2e.test', role: 'admin' } });
  expect(add.status()).toBe(403);
  const patch = await api.patch('/api/admin/users', { headers: { origin: 'https://evil.example' }, data: { id: '00000000-0000-4000-8000-000000000000', action: 'disable' } });
  expect(patch.status()).toBe(403);
  await api.dispose();
});

test('drill 1: the sixth wrong password is refused as too many attempts; it works again after the window', async ({ page }) => {
  test.setTimeout((WINDOW_MIN * 60 + 90) * 1000);
  // Scoped to the sign-in panel: Next.js has its own (empty) route-announcer alert.
  const alert = page.getByRole('region', { name: 'Sign in' }).getByRole('alert');
  for (let k = 1; k <= 5; k++) {
    await signIn(page, USERS.locked, `wrong password number ${k}`);
    await expect(alert).toHaveText('Email or password is wrong');
  }
  // Sixth attempt: refused without checking, even with the RIGHT password.
  await signIn(page, USERS.locked, PASSWORD);
  await expect(alert).toHaveText(/^Too many attempts\. Try again in 1 minute\.$/);
  await page.waitForTimeout(WINDOW_MIN * 60_000 + 3_000);
  await signIn(page, USERS.locked, PASSWORD);
  await expect(page).toHaveURL(/\/app\/incidents$/);
});
