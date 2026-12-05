// Every page in both themes: the theme comes from the server (data-theme is in the first
// HTML, so no flash), the toggle is remembered across a reload, every page renders with no
// CSP violation. Screenshots of the four main screens go to E2E_SHOTS for the visual check.
import { request as pwRequest } from '@playwright/test';
import { HOSTILE_ID, KC_ID, USERS, WEB, contextAs, checkWatch, expect, test } from './fixtures';

const SHOTS = process.env.E2E_SHOTS;
const PAGES = (id: string) => ['/app/incidents', `/app/incidents/${id}`, `/app/incidents/${id}/graph`, `/app/incidents/${id}/graph?view=text`, '/app/admin/users', '/change-password'];

for (const theme of ['dark', 'light'] as const) {
  test(`every page renders in ${theme} with the theme in the first HTML`, async ({ browser }) => {
    const { ctx, page, w } = await contextAs(browser, USERS.admin, theme);
    for (const p of PAGES(KC_ID)) {
      const res = await page.goto(p);
      expect(res!.status(), p).toBe(200);
      // The server already put data-theme on <html>: no flash of the other theme.
      expect(await res!.text(), p).toMatch(new RegExp(`<html[^>]*data-theme="${theme}"`));
      await expect(page.locator('main')).toBeVisible();
    }
    for (const p of ['/', '/login']) {
      const anon = await pwRequest.newContext({ baseURL: WEB, extraHTTPHeaders: { cookie: `ks_theme=${theme}` } });
      expect(await (await anon.get(p)).text()).toMatch(new RegExp(`<html[^>]*data-theme="${theme}"`));
      await anon.dispose();
    }
    if (SHOTS) {
      const shots: [string, string, 'dark' | 'light'][] = [
        ['/', 'landing', 'dark'],
        ['/app/incidents', 'incidents', 'dark'],
        [`/app/incidents/${KC_ID}`, 'story', 'light'],
        [`/app/incidents/${KC_ID}/graph`, 'graph', 'dark'],
      ];
      for (const [p, name, t] of shots) {
        await page.goto(p);
        await page.waitForTimeout(1200);
        await page.screenshot({ path: `${SHOTS}/${name}-${theme}${t === theme ? '-reference-theme' : ''}.png`, fullPage: true });
      }
    }
    checkWatch(w);
    await ctx.close();
  });
}

test('the toggle switches at once and is remembered across a reload', async ({ browser }) => {
  const { ctx, page, w } = await contextAs(browser, USERS.viewer, 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByTestId('theme-toggle').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByTestId('theme-toggle')).toHaveAttribute('aria-label', 'Switch to dark theme');
  await expect.poll(async () => (await ctx.cookies()).find((c) => c.name === 'ks_theme')?.value).toBe('light');
  const res = await page.reload();
  expect(await res!.text()).toMatch(/<html[^>]*data-theme="light"/);
  checkWatch(w);
  await ctx.close();
});

test('with no cookie, the system preference decides (light), otherwise dark', async ({ browser }) => {
  const light = await browser.newContext({ colorScheme: 'light' });
  const p = await light.newPage();
  await p.goto('/');
  expect(await p.locator('html').getAttribute('data-theme')).toBeNull();
  expect(await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toUpperCase())).toBe('#F4EDE0');
  await light.close();
  const dark = await browser.newContext({ colorScheme: 'dark' });
  const q = await dark.newPage();
  await q.goto('/');
  expect(await q.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().toUpperCase())).toBe('#14213D');
  await dark.close();
});

test('drill 9: the hostile command lines render as literal text; nothing runs', async ({ browser }) => {
  const { ctx, page, w } = await contextAs(browser, USERS.viewer);
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  for (const p of [`/app/incidents?selected=${HOSTILE_ID}`, `/app/incidents/${HOSTILE_ID}`, `/app/incidents/${HOSTILE_ID}/graph`, `/app/incidents/${HOSTILE_ID}/graph?view=text`]) {
    await page.goto(p);
    await page.waitForTimeout(800);
    expect(await page.locator('main script').count(), p).toBe(0);
    expect(await page.locator('main img').count(), p).toBe(0);
  }
  await page.goto(`/app/incidents/${HOSTILE_ID}`);
  const tree = page.getByTestId('text-tree');
  await expect(tree).toContainText("<script>alert('ks')</script>");
  await expect(tree).toContainText('<img src=x onerror=alert(1)>');
  const text = await tree.innerText();
  expect(text).not.toMatch(/[\u001b\u202e\u200b]/);
  await page.goto(`/app/incidents/${HOSTILE_ID}/graph`);
  await page.locator('[data-node]').first().waitFor();
  await page.locator('[data-kind="top"]').click();
  await expect(page.getByTestId('selected-process')).toContainText('<img src=x onerror=alert(1)>');
  expect(dialogs).toEqual([]);
  checkWatch(w);
  await ctx.close();
});
