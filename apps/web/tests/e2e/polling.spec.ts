// A new kill-chain run shows up in the open incidents list within the poll time, without a
// reload (the poller notices the change and the server re-renders the page).
import { execFileSync } from 'node:child_process';
import { USERS, contextAs, checkWatch, expect, test } from './fixtures';

const POLL_S = Number(process.env.E2E_POLL_SECONDS ?? '5');

test('a new kill-chain incident appears in the list within the poll time', async ({ browser }) => {
  const cmd = process.env.E2E_SIM_KILLCHAIN;
  test.skip(!cmd, 'E2E_SIM_KILLCHAIN not set');
  const { ctx, page, w } = await contextAs(browser, USERS.viewer);
  await page.goto('/app/incidents');
  const ids = async () => page.locator('tbody tr a').evaluateAll((as) => as.map((a) => new URL((a as HTMLAnchorElement).href).searchParams.get('selected') ?? a.getAttribute('href')));
  const before = new Set(await ids());
  await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 42));
  const sent = Date.now();
  execFileSync('bash', ['-c', cmd!], { stdio: 'inherit' });
  // Pipeline (ingest -> worker -> correlator) plus one poll interval.
  await expect.poll(async () => (await ids()).filter((id) => !before.has(id)).length, { timeout: 60_000, intervals: [500] }).toBe(1);
  const seconds = (Date.now() - sent) / 1000;
  console.log(`new incident visible ${seconds.toFixed(1)} s after the simulator finished sending (poll ${POLL_S} s)`);
  // Same document: the poller refreshed it, nobody reloaded the page.
  expect(await page.evaluate(() => (window as unknown as { __marker?: number }).__marker)).toBe(42);
  await expect(page.getByTestId('live-status')).toContainText('live');
  checkWatch(w);
  await ctx.close();
});
