// Landing: works signed out, the four-step demo works by mouse and keyboard, and the page
// makes no API call at all (no /api, no :4100), in both themes.
import { WEB, expect, test } from './fixtures';

for (const theme of ['dark', 'light'] as const) {
  test(`landing (${theme}): hero, how it works, demo steps, no API call`, async ({ page, context, w }) => {
    await context.addCookies([{ name: 'ks_theme', value: theme, url: WEB }]);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Twenty alerts. One story.');
    await page.getByRole('link', { name: 'See the demo' }).click();
    await expect(page).toHaveURL(/#demo$/);
    const panel = page.getByTestId('demo-panel');
    await expect(panel.locator('h3')).toHaveText('The sensor reports everything, raw.');
    await page.getByRole('button', { name: 'Next step →' }).click();
    await expect(panel.locator('h3')).toHaveText('Rules mark what is odd: 9 detections.');
    await page.getByRole('tab', { name: '2 · Detections' }).focus();
    await page.keyboard.press('End');
    await expect(panel.locator('h3')).toHaveText('Possible credential theft with outbound command-and-control traffic.');
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByRole('tab', { selected: true })).toHaveText('3 · Incident');
    await page.getByRole('link', { name: 'How it works' }).first().click();
    await expect(page).toHaveURL(/#how-it-works$/);
    expect(w.requests.filter((u) => new URL(u).pathname.startsWith('/api'))).toEqual([]);
  });
}
