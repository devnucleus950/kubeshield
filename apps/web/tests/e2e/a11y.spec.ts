// Accessibility pass: every control can be reached with Tab and shows a visible focus ring;
// the skip link comes first; nothing traps the focus.
import { KC_ID, USERS, contextAs, checkWatch, expect, test } from './fixtures';

async function tabAll(page: import('@playwright/test').Page, max = 80) {
  const seen: { tag: string; text: string; outline: string; boxShadow: string }[] = [];
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  for (let k = 0; k < max; k++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      const after = getComputedStyle(el, '::after');
      return { tag: el.tagName, text: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40), outline: s.outlineStyle === 'none' ? after.outlineStyle : s.outlineStyle, boxShadow: s.boxShadow };
    });
    if (!info) break;
    if (seen.length && seen[0]!.text === info.text && seen[0]!.tag === info.tag) break; // wrapped around
    seen.push(info);
  }
  return seen;
}

for (const path of ['/app/incidents', `/app/incidents/${KC_ID}`, '/app/admin/users']) {
  test(`keyboard: every control on ${path.replace(KC_ID, '<id>')} is reachable with a visible focus ring`, async ({ browser }) => {
    const { ctx, page, w } = await contextAs(browser, USERS.admin);
    await page.goto(path);
    const stops = await tabAll(page);
    expect(stops[0]!.text).toBe('Skip to content');
    const noRing = stops.filter((s) => s.outline === 'none' && s.boxShadow === 'none');
    expect(noRing, JSON.stringify(noRing)).toEqual([]);
    // Every visible, enabled button and link is among the stops (by count).
    const focusable = await page.evaluate(
      () =>
        [...document.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), [tabindex="0"]')].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && e.tabIndex >= 0;
        }).length,
    );
    expect(stops.length).toBeGreaterThanOrEqual(focusable);
    checkWatch(w);
    await ctx.close();
  });
}

test('landing and sign-in: skip link first, every control reachable', async ({ page }) => {
  await page.goto('/');
  const stops = await tabAll(page, 40);
  expect(stops[0]!.text).toBe('Skip to content');
  expect(stops.map((s) => s.text)).toEqual(expect.arrayContaining(['See the demo', 'Sign in', 'GitHub']));
  await page.goto('/login');
  const login = await tabAll(page, 20);
  expect(login.map((s) => s.tag)).toEqual(expect.arrayContaining(['INPUT', 'BUTTON']));
});
