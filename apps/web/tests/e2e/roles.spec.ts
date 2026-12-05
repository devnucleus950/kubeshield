// Drill 2 (a viewer is blocked from the admin page and API) and drill 4 (disabling a
// signed-in user from the admin page ends their access at their next request).
import { expect, request as pwRequest } from '@playwright/test';
import { PASSWORD, USERS, WEB, contextAs, checkWatch, test } from './fixtures';

test('drill 2: a viewer gets the 404 page and a 404 from the admin API, nothing leaked', async ({ page, w }) => {
  w.allow.push(/status of 404/);
  await page.goto('/login');
  await page.fill('#email', USERS.viewer);
  await page.fill('#password', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL(/\/app\/incidents$/);
  await expect(page.getByRole('link', { name: 'users' })).toHaveCount(0);
  const res = await page.goto('/app/admin/users');
  expect(res!.status()).toBe(404);
  await expect(page.getByTestId('not-found')).toBeVisible();
  const body = await page.content();
  expect(body).not.toContain(USERS.admin);
  const api = await page.request.get('/api/admin/users');
  expect(api.status()).toBe(404);
  const text = await api.text();
  expect(text).not.toContain('@');
  const post = await page.request.post('/api/admin/users', { headers: { origin: WEB }, data: { email: 'x@e2e.test', role: 'admin' } });
  expect(post.status()).toBe(404);
});

test('drill 4: an admin disables a signed-in viewer; the viewer\'s next request is refused', async ({ browser }) => {
  const victim = await contextAs(browser, USERS.viewer2);
  await expect(victim.page.getByTestId('live-status')).toContainText('live');
  const admin = await contextAs(browser, USERS.admin);
  await admin.page.goto('/app/admin/users');
  const row = admin.page.locator('tr', { hasText: USERS.viewer2 });
  await row.getByRole('button', { name: 'disable' }).click();
  await expect(admin.page.getByText(`${USERS.viewer2} is disabled and signed out.`)).toBeVisible();
  await expect(row).toHaveAttribute('data-status', 'disabled');

  // The victim's very next request: the page redirects to sign-in, the API says 401.
  expect((await victim.page.request.get('/api/incidents')).status()).toBe(401);
  await victim.page.goto('/app/incidents');
  await expect(victim.page).toHaveURL(/\/login\?next=/);
  // Re-enable for the rest of the suite.
  await row.getByRole('button', { name: 'enable' }).click();
  await expect(row).toHaveAttribute('data-status', 'active');
  checkWatch(victim.w);
  checkWatch(admin.w);
  await victim.ctx.close();
  await admin.ctx.close();
  const api = await pwRequest.newContext({ baseURL: WEB });
  expect((await api.post('/api/session', { headers: { origin: WEB }, data: { email: USERS.viewer2, password: PASSWORD } })).status()).toBe(200);
  await api.dispose();
});
