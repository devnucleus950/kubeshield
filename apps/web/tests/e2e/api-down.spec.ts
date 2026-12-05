// Drill 7: stop the read API while the incidents page is open. The page says calmly that it
// could not load, the poller keeps trying (backing off), and it recovers on its own when
// the API is back. E2E_API_STOP / E2E_API_START are shell commands from the e2e script.
import { execFileSync } from 'node:child_process';
import { USERS, contextAs, checkWatch, expect, test } from './fixtures';

test('drill 7: read API down and back while the incidents page is open', async ({ browser }) => {
  const stop = process.env.E2E_API_STOP;
  const start = process.env.E2E_API_START;
  test.skip(!stop || !start, 'E2E_API_STOP / E2E_API_START not set');
  test.setTimeout(180_000);
  const { ctx, page, w } = await contextAs(browser, USERS.viewer);
  w.allow.push(/status of 503/);
  await page.goto('/app/incidents');
  await expect(page.getByTestId('live-status')).toContainText('live');
  const polls: number[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/incidents') polls.push(Date.now());
  });

  execFileSync('bash', ['-c', stop!], { stdio: 'inherit' });
  await expect(page.getByTestId('live-status')).toContainText('offline', { timeout: 30_000 });
  await expect(page.getByTestId('live-status')).toContainText('retrying');
  // A fresh load while it is down: the calm message, no raw error.
  const other = await ctx.newPage();
  await other.goto('/app/incidents');
  await expect(other.getByTestId('load-error')).toContainText('Could not load this right now.');
  expect(await other.content()).not.toMatch(/ECONNREFUSED|stack|at Object|TypeError/);
  await other.close();
  const pollsWhileDown = polls.length;

  execFileSync('bash', ['-c', start!], { stdio: 'inherit' });
  await expect(page.getByTestId('live-status')).toContainText('live', { timeout: 90_000 });
  expect(polls.length).toBeGreaterThan(pollsWhileDown); // it kept trying and got through
  checkWatch(w);
  await ctx.close();
});
