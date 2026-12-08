// The response flow in a real browser, against a real responder that changes the kind
// cluster: request, plan, approval with the typed pod name, undo, roles, both themes,
// keyboard, hostile text and the offline banner. Same watch as Phase 4: no CSP violation,
// no console error, no request off the app's origin.
import { execSync } from 'node:child_process';
import type { Browser, Page } from '@playwright/test';
import { checkWatch, contextAs, expect, test, WEB, type Watch } from '../e2e/fixtures';

const env = (name: string) => process.env[name] ?? '';
const ANALYST = env('E2E_ANALYST');
const ADMIN = env('E2E_ADMIN');
const ADMIN2 = env('E2E_ADMIN2');
const VIEWER = env('E2E_VIEWER');
const INCIDENT = env('E2E_INCIDENT');
const POD = env('E2E_TARGET');

// Built from code points so this file stays plain ASCII.
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const HOSTILE = `<img src=x onerror=alert(1)> ${RLO}fdp.exe${ZWSP} {{7*7}} <script>alert(2)</script>`;
const SHOWN = '<img src=x onerror=alert(1)> [U+202E]fdp.exe[U+200B] {{7*7}} <script>alert(2)</script>';

test.describe.configure({ mode: 'serial' });

async function as(browser: Browser, email: string, theme?: 'dark' | 'light') {
  const s = await contextAs(browser, email, theme);
  let dialogs = 0;
  s.page.on('dialog', (d) => {
    dialogs++;
    void d.dismiss();
  });
  return {
    ...s,
    done: async () => {
      expect(dialogs, 'script dialogs').toBe(0);
      checkWatch(s.w as Watch);
      await s.ctx.close();
    },
  };
}

const badge = (page: Page) => page.getByTestId('status-badge').first();
const waitStatus = (page: Page, status: string, timeout = 30_000) => expect(badge(page)).toHaveText(status, { timeout });

async function request(page: Page, kind: 'Alert' | 'Isolate pod', reason: string) {
  await page.goto(`/app/incidents/${INCIDENT}`);
  await page.getByRole('button', { name: 'Respond' }).click();
  await page.getByRole('radio', { name: new RegExp(`^${kind}`) }).check();
  await page.getByRole('textbox', { name: 'Reason' }).fill(reason);
  await page.getByRole('button', { name: 'Send request' }).click();
  await page.waitForURL(/\/app\/responses\/[0-9a-f-]{36}$/);
  return page.url();
}

async function approve(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole('button', { name: 'Approve' }).click();
  const confirm = page.getByRole('button', { name: 'Confirm approval' });
  await expect(confirm).toBeDisabled();
  await page.getByRole('textbox').fill(POD.slice(0, -1));
  await expect(confirm).toBeDisabled();
  await page.getByRole('textbox').fill(POD);
  await confirm.click();
}

let isolation = '';

test('an analyst sends a request; the plan appears; they cannot approve it', async ({ browser }) => {
  const ana = await as(browser, ANALYST);
  isolation = await request(ana.page, 'Isolate pod', HOSTILE);
  await waitStatus(ana.page, 'awaiting approval');
  await expect(ana.page.getByTestId('plan-steps')).toContainText('kubeshield.io/quarantine');
  await expect(ana.page.getByTestId('dry-run').locator('li')).toHaveCount(2);
  await expect(ana.page.getByTestId('dry-run')).toContainText('accepted');
  await expect(ana.page.locator('pre').first()).toContainText('"kind": "NetworkPolicy"');
  await expect(ana.page.getByTestId('reason')).toHaveText(SHOWN);
  await expect(ana.page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(ana.page.getByRole('button', { name: 'Cancel request' })).toHaveCount(1);
  await expect(ana.page.locator('main img, main script')).toHaveCount(0);
  await ana.done();
});

test('a viewer sees no buttons anywhere', async ({ browser }) => {
  const vic = await as(browser, VIEWER);
  await vic.page.goto(`/app/incidents/${INCIDENT}`);
  await expect(vic.page.getByTestId('incident-responses')).toBeVisible();
  await expect(vic.page.getByRole('button', { name: 'Respond' })).toHaveCount(0);
  await vic.page.goto(isolation);
  await expect(vic.page.getByTestId('trail')).toBeVisible();
  await expect(vic.page.locator('main button')).toHaveCount(0);
  await expect(vic.page.getByTestId('awaiting-count')).toHaveCount(0);
  await vic.done();
});

test('an admin approves with the typed pod name and the pod is isolated', async ({ browser }) => {
  const ada = await as(browser, ADMIN);
  await ada.page.goto('/app/responses');
  await expect(ada.page.getByTestId('awaiting-count')).toContainText('1');
  await expect(ada.page.getByTestId('response-row').first()).toContainText(ANALYST);
  await approve(ada.page, isolation);
  await waitStatus(ada.page, 'done');
  await expect(ada.page.getByTestId('result')).toContainText('The pod is isolated');
  await expect(ada.page.getByTestId('trail')).toContainText('create networkpolicies');
  await ada.done();
});

test('undo goes through the same two people', async ({ browser }) => {
  const ana = await as(browser, ANALYST);
  await ana.page.goto(isolation);
  await ana.page.getByRole('button', { name: 'Request undo' }).click();
  await ana.page.getByRole('textbox').fill('investigation is finished, reconnect it');
  await ana.page.getByRole('button', { name: 'Send undo request' }).click();
  await ana.page.waitForURL((u) => /\/app\/responses\/[0-9a-f-]{36}$/.test(u.pathname) && u.href !== isolation);
  const undo = ana.page.url();
  await waitStatus(ana.page, 'awaiting approval');
  const bob = await as(browser, ADMIN2);
  await approve(bob.page, undo);
  await waitStatus(bob.page, 'done');
  await expect(bob.page.getByTestId('result')).toContainText('The isolation is undone');
  await ana.done();
  await bob.done();
});

test('an admin cannot approve their own request: no button', async ({ browser }) => {
  const ada = await as(browser, ADMIN);
  const url = await request(ada.page, 'Alert', 'acknowledging this incident myself');
  await ada.page.goto(url);
  await waitStatus(ada.page, 'awaiting approval').catch(async () => {
    await ada.page.reload();
    await waitStatus(ada.page, 'awaiting approval');
  });
  await expect(ada.page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(ada.page.getByText('You asked for this, so someone else must approve it.')).toBeVisible();
  const bob = await as(browser, ADMIN2);
  await bob.page.goto(url);
  await bob.page.getByRole('button', { name: 'Reject' }).click();
  await bob.page.getByRole('textbox').fill(HOSTILE);
  await bob.page.getByRole('button', { name: 'Confirm rejection' }).click();
  await waitStatus(bob.page, 'rejected');
  await expect(bob.page.getByTestId('note')).toHaveText(SHOWN);
  await expect(bob.page.locator('main img, main script')).toHaveCount(0);
  await bob.page.goto('/app/audit?event=rejected');
  await expect(bob.page.getByTestId('audit-row').first()).toContainText('note: <img');
  await expect(bob.page.locator('main img, main script')).toHaveCount(0);
  await ada.done();
  await bob.done();
});

test('every new page in both themes', async ({ browser }) => {
  for (const theme of ['dark', 'light'] as const) {
    const s = await as(browser, ADMIN2, theme);
    for (const [name, path] of [
      ['responses', '/app/responses'],
      ['response', new URL(isolation).pathname],
      ['audit', '/app/audit'],
      ['incident', `/app/incidents/${INCIDENT}`],
    ] as const) {
      const html = await (await s.page.goto(path))!.text();
      expect(html).toContain(`data-theme="${theme}"`);
      await expect(s.page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(s.page.locator('main')).toBeVisible();
      if (env('E2E_SHOTS')) await s.page.screenshot({ path: `${env('E2E_SHOTS')}/${name}-${theme}.png`, fullPage: true });
    }
    await s.done();
  }
});

/** Presses Tab until the focused element matches, and checks it has a visible focus ring. */
async function tabTo(page: Page, role: string, name: RegExp) {
  const target = page.getByRole(role as 'button', { name });
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) {
      expect(await target.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
      return;
    }
  }
  throw new Error(`could not reach ${role} ${name} with Tab`);
}

test('the whole request can be made and cancelled by keyboard', async ({ browser }) => {
  const ana = await as(browser, ANALYST);
  await ana.page.goto(`/app/incidents/${INCIDENT}`);
  await tabTo(ana.page, 'button', /^Respond$/);
  await ana.page.keyboard.press('Enter');
  await tabTo(ana.page, 'radio', /^Alert/);
  await tabTo(ana.page, 'textbox', /^Reason$/);
  await ana.page.keyboard.type('requested with the keyboard only');
  await tabTo(ana.page, 'button', /^Send request$/);
  await ana.page.keyboard.press('Enter');
  await ana.page.waitForURL(/\/app\/responses\/[0-9a-f-]{36}$/);
  await waitStatus(ana.page, 'awaiting approval');
  await tabTo(ana.page, 'button', /^Cancel request$/);
  await ana.page.keyboard.press('Enter');
  await waitStatus(ana.page, 'cancelled');
  await ana.done();
});

test('approving and rejecting by keyboard, and every control on the new pages is reachable', async ({ browser }) => {
  const ana = await as(browser, ANALYST);
  const url = await request(ana.page, 'Isolate pod', 'to be approved by keyboard, then rejected');
  await waitStatus(ana.page, 'awaiting approval');
  const ada = await as(browser, ADMIN);
  await ada.page.goto(url);
  await tabTo(ada.page, 'button', /^Approve$/);
  await ada.page.keyboard.press('Enter');
  await expect(ada.page.getByRole('textbox')).toBeFocused();
  await ada.page.keyboard.type(POD);
  await tabTo(ada.page, 'button', /^Confirm approval$/);
  // Reachable and active; rejected instead, so the cluster is not touched here.
  await ada.page.goto(url);
  await tabTo(ada.page, 'button', /^Reject$/);
  await ada.page.keyboard.press('Enter');
  await ada.page.keyboard.type('rejected with the keyboard');
  await tabTo(ada.page, 'button', /^Confirm rejection$/);
  await ada.page.keyboard.press('Enter');
  await waitStatus(ada.page, 'rejected');

  for (const path of ['/app/responses', '/app/audit', new URL(url).pathname]) {
    await ada.page.goto(path);
    const wanted = await ada.page.locator('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), pre[tabindex]').count();
    const reached = new Set<string>();
    for (let i = 0; i < wanted + 5; i++) {
      await ada.page.keyboard.press('Tab');
      const mark = await ada.page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        el.dataset.tabbed ||= String(document.querySelectorAll('[data-tabbed]').length + 1);
        return getComputedStyle(el).outlineStyle === 'none' ? `NO RING ${el.outerHTML.slice(0, 80)}` : el.dataset.tabbed;
      });
      if (mark) reached.add(mark);
    }
    expect([...reached].filter((m) => m.startsWith('NO RING')), path).toEqual([]);
    expect(reached.size, path).toBeGreaterThanOrEqual(wanted);
  }
  await ana.done();
  await ada.done();
});

test('with the responder stopped a request waits and says so; it continues on restart (drill 16)', async ({ browser }) => {
  execSync(env('E2E_RESPONDER_STOP'), { shell: '/bin/bash' });
  const ana = await as(browser, ANALYST);
  let url = '';
  try {
    url = await request(ana.page, 'Alert', 'sent while the responder is down');
    await expect(ana.page.getByTestId('responder-banner')).toHaveText(/Responder offline since \d\d:\d\d UTC: requests will wait\./, { timeout: 45_000 });
    await waitStatus(ana.page, 'planning');
    if (env('E2E_SHOTS')) await ana.page.screenshot({ path: `${env('E2E_SHOTS')}/offline.png`, fullPage: true });
  } finally {
    execSync(env('E2E_RESPONDER_START'), { shell: '/bin/bash' });
  }
  expect(url).toContain(`${WEB}/app/responses/`);
  await waitStatus(ana.page, 'awaiting approval');
  await expect(ana.page.getByTestId('responder-banner')).toHaveText('Responder online, execution on.');
  await ana.done();
});
