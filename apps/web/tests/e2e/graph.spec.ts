// The process graph with the mouse and the keyboard (section 9): Tab walks the nodes in
// tree order, Enter selects, a click selects, "fit" works, and the text view is one link away.
import { KC_ID, USERS, contextAs, checkWatch, expect, test } from './fixtures';

test('graph: highest node selected on load, mouse and keyboard selection, fit, text view', async ({ browser }) => {
  const { ctx, page, w } = await contextAs(browser, USERS.viewer);
  await page.goto(`/app/incidents/${KC_ID}/graph`);
  await page.locator('[data-node]').first().waitFor();
  const panel = page.getByTestId('selected-process');
  await expect(panel).toContainText('cat /etc/shadow');
  await expect(panel).toContainText('80 · highest in incident');
  await expect(page.locator('[data-kind="top"]')).toHaveAttribute('aria-pressed', 'true');

  // Mouse
  await page.locator('[data-node="n3"]').click();
  await expect(panel).toContainText('kubectl get pods -n payments');
  await expect(page.locator('[data-node="n3"]')).toHaveAttribute('aria-pressed', 'true');

  // Keyboard: from the link before the canvas, Tab reaches every node in tree order.
  await page.getByRole('link', { name: 'back to the story' }).focus();
  const order: string[] = [];
  for (let k = 0; k < 7; k++) {
    await page.keyboard.press('Tab');
    order.push((await page.evaluate(() => document.activeElement?.getAttribute('data-node'))) ?? '?');
  }
  expect(order).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7']);
  // The focus ring is visible on the focused node.
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(panel).toContainText('nc 203.0.113.9 4444');

  await page.getByRole('button', { name: 'fit' }).click();
  await page.getByRole('link', { name: 'show as text' }).click();
  await expect(page).toHaveURL(/view=text$/);
  await expect(page.getByTestId('text-tree').locator('li')).toHaveCount(7);
  checkWatch(w);
  await ctx.close();
});
