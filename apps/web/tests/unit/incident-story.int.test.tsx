// @vitest-environment jsdom
// Step 7: the incident story page. The page is called as a signed-in viewer (a real session
// in kubeshield_test, the read API faked with the dev database's kill-chain incident); its
// <main> is rendered with testing-library and every number on it is checked against the
// API response. Also: merged, unknown and malformed ids, the API being down, and hostile
// text from the evidence.
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';
import { fakeApi, fakeState, fixtures } from './fake-api';

useTestSettings({ LOGIN_IP_MAX_FAILURES: '10000' });

class NotFound extends Error {}
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new NotFound();
  },
}));
const state = { token: null as string | null };
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'ks_session' && state.token ? { value: state.token } : undefined) }),
  headers: async () => new Headers({ 'x-ks-path': '/app/incidents/x' }),
}));
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const session = await import('../../app/api/session/route');
const { db } = await import('../../lib/db');
const Page = (await import('../../app/app/incidents/[id]/page')).default;
const { TextTree } = await import('../../components/story/TextTree');
const { ScoreRuler } = await import('../../components/story/ScoreRuler');
const { LoadError } = await import('../../components/LoadError');

const K = fixtures.killChain;
let admin: pg.Pool;
let users: TestUsers;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-story-test.example');
  await users.make('vic', 'viewer');
  state.token = sessionFrom(await session.POST(req('/api/session', { method: 'POST', body: { email: users.email('vic'), password: 'correct horse battery' } })))!.split('=')[1]!;
});

afterEach(() => {
  cleanup();
  fakeState.fail = null;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

function findAll(node: unknown, type: unknown, out: { type: unknown; props: Record<string, unknown> }[] = []) {
  if (Array.isArray(node)) for (const n of node) findAll(n, type, out);
  else if (node && typeof node === 'object' && 'props' in node) {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (el.type === type) out.push(el);
    findAll(el.props.children, type, out);
  }
  return out;
}

/** The page's <main>, rendered (the header holds an async server component, so it is left out). */
async function renderMain(id: string) {
  const tree = await Page({ params: Promise.resolve({ id }) });
  const main = findAll(tree, 'main')[0]!;
  render(main as unknown as ReactElement);
  return tree;
}

async function outcome(id: string): Promise<'notFound' | 'ok'> {
  try {
    await Page({ params: Promise.resolve({ id }) });
    return 'ok';
  } catch (e) {
    if (e instanceof NotFound) return 'notFound';
    throw e;
  }
}

describe('the story of the kill-chain incident', () => {
  it('header: incident line, headline as title, meta row and the big risk block, all from the API', async () => {
    await renderMain(K.id);
    expect(screen.getByTestId('incident-line').textContent).toBe('Incident 2052edc6 · critical · closed');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Possible credential theft with outbound command-and-control traffic');
    expect(document.body.textContent).toContain('payments-7fbb7fc75c-kwwxv');
    expect(document.body.textContent).toContain('deploy payments');
    expect(document.body.textContent).toContain('2026-12-04 08:27:36 → :51 UTC');
    const follows = screen.getByRole('link', { name: 'd52fd2e3' });
    expect(follows.getAttribute('href')).toBe(`/app/incidents/${K.previous_incident_id}`);
    const risk = screen.getByTestId('big-risk');
    expect(risk.getAttribute('aria-label')).toBe('risk score 100, critical');
    expect(risk.textContent).toBe('Risk score1009 detections · 4 stages · 15 s');
  });

  it('01: the ruler heading, its segments and the API factor labels', async () => {
    await renderMain(K.id);
    expect(screen.getByRole('heading', { name: '01 / How 100 adds up · raw 120, capped at 100' })).toBeTruthy();
    const ruler = screen.getByTestId('ruler');
    expect(ruler.getAttribute('aria-label')).toContain('80 base, +24 stages, +10 forward, +6 repeats');
    expect(ruler.querySelectorAll('rect[data-key]')).toHaveLength(4);
    expect(screen.getByTestId('ruler-cap').getAttribute('x1')).toBe('83.333%');
    expect(screen.getByTestId('ruler-hatch').getAttribute('x')).toBe('83.333%');
    for (const f of K.risk_factors) expect(document.body.textContent).toContain(f.label);
  });

  it('02: five timeline groups with danger markers, facts and command lines', async () => {
    await renderMain(K.id);
    const groups = document.querySelectorAll('ol[class*="timeline"] > li');
    expect(groups).toHaveLength(5);
    expect([...groups].map((g) => g.getAttribute('data-danger'))).toEqual(['false', 'false', 'true', 'true', 'true']);
    expect(groups[1]!.textContent).toContain('08:27:39 · discovery · KS-RT-012 ×2');
    expect(groups[2]!.querySelector('code')!.textContent).toBe('cat /etc/shadow');
    for (const e of K.explanation.timeline) expect(document.body.textContent).toContain(e.fact);
  });

  it('03, 04, limits; a viewer gets no Respond button at all', async () => {
    await renderMain(K.id);
    expect(document.body.textContent).toContain(K.explanation.summary);
    const checks = screen.getByRole('heading', { name: '04 / What to check' }).parentElement!.querySelectorAll('li');
    expect(checks).toHaveLength(K.explanation.what_to_check.length);
    expect(checks[0]!.textContent).toBe(`01${K.explanation.what_to_check[0]}`);
    expect(screen.getByRole('complementary', { name: 'Limits' }).textContent).toBe(`Limits ${K.explanation.limits.join(' ')}`);
    expect(screen.queryByRole('button', { name: /respond/i })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Responses for this incident' })).toBeTruthy();
  });

  it('05: the text tree with danger rows and the graph link', async () => {
    await renderMain(K.id);
    const tree = screen.getByTestId('text-tree');
    const rows = tree.querySelectorAll('li');
    expect(rows).toHaveLength(7);
    expect([...rows].filter((r) => r.getAttribute('data-danger') === 'true')).toHaveLength(3);
    expect(screen.getByRole('link', { name: 'open as graph →' }).getAttribute('href')).toBe(`/app/incidents/${K.id}/graph`);
  });

  it('an upper-case id finds the same incident', async () => {
    await renderMain(K.id.toUpperCase());
    expect(screen.getByTestId('incident-line').textContent).toContain('2052edc6');
  });
});

describe('ids that are not a story', () => {
  it('unknown id -> calm 404 (notFound)', async () => {
    expect(await outcome('bbbbbbbb-0000-4000-8000-000000000009')).toBe('notFound');
  });

  it('malformed ids never reach the API -> 404', async () => {
    const spy = vi.spyOn(fakeApi, 'incident');
    for (const bad of ['x', '../stats', '2052edc6', `${K.id}?a=1`, `${K.id}/../x`]) expect(await outcome(bad)).toBe('notFound');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('merged id -> a page linking to the incident it was merged into', async () => {
    await renderMain('aaaaaaaa-0000-4000-8000-000000000001');
    expect(screen.getByTestId('merged')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open incident 2052edc6 →' }).getAttribute('href')).toBe(`/app/incidents/${K.id}`);
  });

  it('API down -> the calm load error with its request id, no story', async () => {
    fakeState.fail = 'unavailable';
    const tree = await Page({ params: Promise.resolve({ id: K.id }) });
    expect(findAll(tree, LoadError)).toHaveLength(1);
    expect(findAll(tree, ScoreRuler)).toHaveLength(0);
  });
});

describe('hostile evidence text', () => {
  it('a command line with markup and bidi-looking text is rendered as text, never as HTML', () => {
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const roots = structuredClone(K.process_tree.roots);
    roots[0]!.children[0]!.cmdline = evil;
    render(<TextTree roots={roots} detections={K.detections} truncated={false} />);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByTestId('text-tree').textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('a truncated tree says so', () => {
    render(<TextTree roots={K.process_tree.roots} detections={K.detections} truncated />);
    expect(screen.getByRole('note').textContent).toContain('cut short');
  });
});
