// @vitest-environment jsdom
// Step 6: the incidents list. The /api/incidents route as every kind of visitor (real
// sessions in kubeshield_test, the read API faked with fixtures), the page when the API
// is down, the list components, and the poller's pause / back-off behaviour.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';
import { fakeApi, fakeState, fixtures } from './fake-api';

useTestSettings({ LOGIN_GLOBAL_MAX_FAILURES: '10000', INCIDENTS_POLL_SECONDS: '10' });

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push() {}, replace() {} }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new Error('notFound');
  },
}));
const state = { token: null as string | null };
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'ks_session' && state.token ? { value: state.token } : undefined) }),
  headers: async () => new Headers({ 'x-ks-path': '/app/incidents' }),
}));
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const route = await import('../../app/api/incidents/route');
const session = await import('../../app/api/session/route');
const { db } = await import('../../lib/db');
const { StatTiles } = await import('../../components/incidents/StatTiles');
const { IncidentTable } = await import('../../components/incidents/IncidentTable');
const { PreviewPanel } = await import('../../components/incidents/PreviewPanel');
const { StageSquares } = await import('../../components/StageSquares');
const { IncidentsPoller, nextDelay } = await import('../../components/incidents/IncidentsPoller');

let admin: pg.Pool;
let users: TestUsers;
const cookie: Record<string, string> = {};

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-list-test.example');
  for (const [n, role, mustChange] of [['vic', 'viewer', false], ['ana', 'analyst', false], ['ada', 'admin', false], ['pen', 'viewer', true]] as const) {
    await users.make(n, role, { mustChange });
    cookie[n] = sessionFrom(await session.POST(req('/api/session', { method: 'POST', body: { email: users.email(n), password: 'correct horse battery' } })))!;
  }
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

const get = (q: string, who: string | null) => route.GET(req(`/api/incidents${q}`, { cookie: who ? cookie[who] : null }));

describe('GET /api/incidents', () => {
  it('signed out: 401; password change pending: 403', async () => {
    expect((await get('', null)).status).toBe(401);
    expect((await get('', 'pen')).status).toBe(403);
  });

  it('viewer, analyst and admin get the list fields only, the tiles and a signature; no-store', async () => {
    for (const who of ['vic', 'ana', 'ada']) {
      const r = await get('', who);
      expect(r.status, who).toBe(200);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const body = await r.json();
      expect(body.items).toHaveLength(5);
      expect(Object.keys(body.items[0]).sort()).toEqual(['detection_count', 'id', 'last_event_time', 'namespace', 'pod', 'previous_incident_id', 'risk_band', 'risk_score', 'stages', 'status']);
      expect(body.stats).toEqual(fixtures.stats);
      expect(typeof body.signature).toBe('string');
      expect(JSON.stringify(body)).not.toMatch(/summary|title|x-api-key|API_READ_KEY/);
    }
  });

  it('filters are passed through; anything else is 400', async () => {
    const closed = await (await get('?status=closed', 'vic')).json();
    expect(closed.items).toHaveLength(5);
    const open = await (await get('?status=open', 'vic')).json();
    expect(open.items).toHaveLength(0);
    const high = await (await get('?min_score=99', 'vic')).json();
    expect(high.items.every((i: { risk_score: number }) => i.risk_score >= 99)).toBe(true);
    for (const q of ['?status=all', '?min_score=101', '?min_score=-1', '?limit=5', '?status=open&status=closed', '?before=x']) {
      expect((await get(q, 'vic')).status, q).toBe(400);
    }
  });

  it('read API down or misconfigured: a calm 503, no details', async () => {
    for (const fail of ['unavailable', 'config', 'invalid'] as const) {
      fakeState.fail = fail;
      const r = await get('', 'vic');
      expect(r.status).toBe(503);
      expect(await r.json()).toEqual({ error: { code: 'unavailable', message: 'Could not load this right now' } });
    }
  });
});

/** Finds elements of a given component type in a returned (not rendered) React tree. */
function findAll(node: unknown, type: unknown, out: { props: Record<string, unknown> }[] = []): { props: Record<string, unknown> }[] {
  if (Array.isArray(node)) for (const n of node) findAll(n, type, out);
  else if (node && typeof node === 'object' && 'props' in node) {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (el.type === type) out.push(el);
    findAll(el.props.children, type, out);
  }
  return out;
}

/** data-testid -> text of the elements that carry one, in a returned (not rendered) tree. */
function testIds(node: unknown, out: Record<string, string> = {}): Record<string, string> {
  if (Array.isArray(node)) for (const n of node) testIds(n, out);
  else if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props: Record<string, unknown> }).props;
    if (typeof props['data-testid'] === 'string') out[props['data-testid']] = textOf(props.children);
    testIds(props.children, out);
  }
  return out;
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  return node && typeof node === 'object' && 'props' in node ? textOf((node as { props: { children?: unknown } }).props.children) : '';
}

describe('the page (server tree)', () => {
  it('API down: the calm "could not load" message, no table, and the poller still runs', async () => {
    const Page = (await import('../../app/app/incidents/page')).default;
    const { LoadError } = await import('../../components/LoadError');
    state.token = cookie.vic!.split('=')[1]!;
    fakeState.fail = 'unavailable';
    const tree = await Page({ searchParams: Promise.resolve({}) });
    expect(findAll(tree, LoadError)).toHaveLength(1);
    expect(findAll(tree, IncidentTable)).toHaveLength(0);
    const poller = findAll(tree, IncidentsPoller);
    expect(poller).toHaveLength(1);
    expect(poller[0]!.props).toMatchObject({ signature: 'error', intervalMs: 10_000 });
  });

  it('empty states: nothing on file says KubeShield is watching; a filter with no match says so', async () => {
    const Page = (await import('../../app/app/incidents/page')).default;
    state.token = cookie.vic!.split('=')[1]!;
    const html = async (query: Record<string, string>) => {
      const tree = await Page({ searchParams: Promise.resolve(query) });
      expect(findAll(tree, IncidentTable)).toHaveLength(0);
      return testIds(tree);
    };
    const nothing = { ...fixtures.stats, open_incidents: 0, critical_incidents: 0, pods_involved: 0, detections_grouped: 0, incidents_total: 0 };
    const stats = vi.spyOn(fakeApi, 'stats').mockResolvedValue(nothing);
    const list = vi.spyOn(fakeApi, 'listIncidents').mockResolvedValue({ items: [], limit: 50, next_before: null });
    expect(await html({})).toEqual({ empty: 'Nothing to report. KubeShield is watching.' });
    stats.mockRestore();
    expect(await html({ status: 'open' })).toEqual({ 'empty-filter': 'No incidents match this filter.' });
    list.mockRestore();
  });

  it('selected comes from ?selected= (validated); unknown or junk values fall back to the first row', async () => {
    const Page = (await import('../../app/app/incidents/page')).default;
    state.token = cookie.vic!.split('=')[1]!;
    const second = fixtures.list.items[1]!.id;
    const t1 = await Page({ searchParams: Promise.resolve({ selected: second.toUpperCase(), status: 'closed' }) });
    expect(findAll(t1, IncidentTable)[0]!.props).toMatchObject({ selectedId: second, filter: 'closed' });
    expect(findAll(t1, IncidentsPoller)[0]!.props.query).toBe('status=closed');
    const t2 = await Page({ searchParams: Promise.resolve({ selected: '<script>', status: 'bogus' }) });
    expect(findAll(t2, IncidentTable)[0]!.props).toMatchObject({ selectedId: fixtures.list.items[0]!.id, filter: 'all' });
  });
});

describe('list components', () => {
  it('stat tiles: open 0 in --ok, critical in danger text, "36 → 5"', () => {
    render(<StatTiles stats={fixtures.stats} />);
    expect(screen.getByTestId('tile-open').textContent).toBe('0');
    expect(screen.getByTestId('tile-open').className).toMatch(/ok/);
    expect(screen.getByTestId('tile-critical').className).toMatch(/danger/);
    expect(screen.getByTestId('tile-grouped').textContent).toBe('36 →  into 5');
    cleanup();
    render(<StatTiles stats={{ ...fixtures.stats, open_incidents: 2 }} />);
    expect(screen.getByTestId('tile-open').className).toMatch(/danger/);
  });

  it('stage squares carry an aria-label and the right fills', () => {
    render(<StageSquares stages={['execution', 'command_and_control', 'persistence']} />);
    const img = screen.getByRole('img');
    expect(img.getAttribute('aria-label')).toBe('Stages: execution, command and control, persistence');
    const squares = img.querySelectorAll('[data-stage]');
    expect([...squares].map((s) => s.getAttribute('data-present'))).toEqual(['true', 'false', 'false', 'true']);
    expect(img.textContent).toBe('persistence');
  });

  it('table rows: risk block, pod, namespace, short id, "follows", links keep the filter', () => {
    render(<IncidentTable items={fixtures.list.items} filter="closed" selectedId={fixtures.list.items[0]!.id} more={false} />);
    const first = screen.getAllByTestId('incident-row')[0]!;
    expect(within(first).getByRole('img', { name: 'risk 100, critical' })).toBeTruthy();
    expect(first.textContent).toContain('payments-7fbb7fc75c-kwwxv');
    expect(first.textContent).toContain('payments · 2052edc6 · follows d52fd2e3');
    const link = within(first).getByRole('link');
    expect(link.getAttribute('href')).toBe(`/app/incidents?status=closed&selected=${fixtures.list.items[0]!.id}`);
    expect(link.getAttribute('aria-current')).toBe('true');
    expect(screen.getByText(/E execution · D discovery · C credential access · X command and control/)).toBeTruthy();
  });

  it('preview: headline from the API, breakdown, five lines grouped by second, danger lines marked', () => {
    render(<PreviewPanel incident={fixtures.killChain} />);
    const p = screen.getByTestId('preview');
    expect(within(p).getByRole('heading').textContent).toBe('Possible credential theft with outbound command-and-control traffic');
    expect(p.textContent).toContain('80 base');
    expect(p.textContent).toContain('+24 stages +10 forward +6 repeats');
    expect(p.textContent).toContain('-20 capped');
    const lines = p.querySelectorAll('ol li');
    expect([...lines].map((l) => l.textContent?.slice(0, 3))).toEqual([':36', ':39', ':45', ':48', ':51']);
    expect(lines[1]!.textContent).toContain('Container contacted the Kubernetes API ×2');
    expect([...lines].map((l) => l.className.includes('miniDanger'))).toEqual([false, false, true, true, true]);
    expect(within(p).getByRole('link').getAttribute('href')).toBe(`/app/incidents/${fixtures.killChain.id}`);
  });
});

describe('poller', () => {
  it('back-off doubles after each error, capped at 5 minutes', () => {
    expect([0, 1, 2, 3, 10].map((e) => nextDelay(10_000, e))).toEqual([10_000, 20_000, 40_000, 80_000, 300_000]);
  });

  it('polls on the interval, refreshes only on a change, pauses while hidden, backs off on errors', async () => {
    vi.useFakeTimers();
    let signature = 'A';
    let fail = false;
    const fetchMock = vi.fn(async (_url: string) => (fail ? new Response('{}', { status: 503 }) : new Response(JSON.stringify({ signature }), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    refresh.mockClear();
    try {
      render(<IncidentsPoller query="status=open" signature="A" intervalMs={10_000} />);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![0]).toBe('/api/incidents?status=open');
      expect(refresh).not.toHaveBeenCalled();

      signature = 'B';
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(refresh).toHaveBeenCalledTimes(1);

      // Hidden: no requests at all, however long.
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // Visible again: polls at once.
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Errors: the next tries come after 20 s, then 40 s.
      fail = true;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await act(async () => vi.advanceTimersByTimeAsync(19_000));
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(fetchMock).toHaveBeenCalledTimes(5);
      // Recovery: back to the normal interval.
      fail = false;
      signature = 'C';
      await act(async () => vi.advanceTimersByTimeAsync(40_000));
      expect(fetchMock).toHaveBeenCalledTimes(6);
      expect(refresh).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(fetchMock).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
