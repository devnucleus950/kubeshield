// The response pages called directly with real sessions: which buttons each role gets on a
// request (the routes and the database check again), what the Audit and list pages hold, and
// who sees Respond on an incident.
import type pg from 'pg';
import type { ReactElement, ReactNode } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';
import { fakeApi, fixtures } from './fake-api';

useTestSettings({ LOGIN_IP_MAX_FAILURES: '10000' });

const state = { token: null as string | null };
class NotFound extends Error {}
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'ks_session' && state.token ? { value: state.token } : undefined) }),
  headers: async () => new Headers({ 'x-ks-path': '/app/responses' }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new NotFound();
  },
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
}));
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const session = await import('../../app/api/session/route');
const lib = await import('../../lib/responses');
const { db } = await import('../../lib/db');
const Detail = (await import('../../app/app/responses/[id]/page')).default;
const List = (await import('../../app/app/responses/page')).default;
const Audit = (await import('../../app/app/audit/page')).default;
const Story = (await import('../../app/app/incidents/[id]/page')).default;
const { DecisionActions } = await import('../../components/DecisionActions');
const { RespondPanel } = await import('../../components/RespondPanel');
const { ResponseTable } = await import('../../components/ResponseTable');
const { Poller } = await import('../../components/Poller');
const { AppHeader } = await import('../../components/AppHeader');

const K = fixtures.killChain;
let admin: pg.Pool;
let users: TestUsers;
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-respages-test.example');
  for (const [name, role] of [['vic', 'viewer'], ['ana', 'analyst'], ['ada', 'admin'], ['bob', 'admin']] as const) {
    ids[name] = await users.make(name, role);
    const r = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email(name), password: 'correct horse battery' } }));
    tokens[name] = sessionFrom(r)!.split('=')[1]!;
  }
});
beforeEach(async () => {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query(`UPDATE response_requests SET status = 'cancelled' WHERE status IN ('planning', 'awaiting_approval', 'approved', 'executing')`);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
});
afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

function findAll(node: ReactNode, type: unknown, out: ReactElement<Record<string, unknown>>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, type, out));
  else if (node && typeof node === 'object') {
    const el = node as ReactElement<Record<string, unknown>>;
    if (el.type === type) out.push(el);
    findAll(el.props?.children as ReactNode, type, out);
    findAll(el.props?.right as ReactNode, type, out);
  }
  return out;
}

const make = (who: string, kind: 'alert' | 'isolate' = 'isolate') =>
  lib.createRequest(ids[who]!, { kind, incidentId: K.id, namespace: 'payments', pod: K.pod!, podUid: K.pod_uid, reason: 'credential theft in progress' });
/** Sets a status directly (superuser, triggers off): only the page's view matters here. */
async function force(id: string, status: string) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query('UPDATE response_requests SET status = $2 WHERE id = $1', [id, status]);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

async function buttons(who: string, id: string) {
  state.token = tokens[who]!;
  const tree = await Detail({ params: Promise.resolve({ id }) });
  const actions = findAll(tree, DecisionActions);
  return actions[0] ? Object.entries(actions[0].props.allowed as Record<string, boolean>).filter(([, v]) => v).map(([k]) => k) : [];
}

describe('buttons on a request', () => {
  it('waiting: another admin approves or rejects; the requester cancels; others get none', async () => {
    const id = await make('ana');
    await force(id, 'awaiting_approval');
    expect(await buttons('ada', id)).toEqual(['approve', 'reject']);
    expect(await buttons('ana', id)).toEqual(['cancel']);
    expect(await buttons('vic', id)).toEqual([]);
  });

  it('an admin\'s own request has no approve button (drill 2)', async () => {
    const id = await make('ada');
    await force(id, 'awaiting_approval');
    expect(await buttons('ada', id)).toEqual(['cancel']);
    expect(await buttons('bob', id)).toEqual(['approve', 'reject']);
  });

  it('a finished isolation offers undo to analysts and admins, once', async () => {
    const id = await make('ana');
    await force(id, 'done');
    expect(await buttons('ana', id)).toEqual(['undo']);
    expect(await buttons('ada', id)).toEqual(['undo']);
    expect(await buttons('vic', id)).toEqual([]);
    await lib.createUndo(ids.ana!, id, 'investigation is finished');
    expect(await buttons('ada', id)).toEqual([]);
    const alert = await make('ana', 'alert');
    await force(alert, 'done');
    expect(await buttons('ana', alert)).toEqual([]);
  });

  it('the page polls only while planning, approved or executing', async () => {
    const id = await make('ana');
    state.token = tokens.vic!;
    for (const [status, polls] of [['planning', 1], ['awaiting_approval', 0], ['approved', 1], ['executing', 1], ['done', 0], ['invalid', 0]] as const) {
      await force(id, status);
      expect(findAll(await Detail({ params: Promise.resolve({ id }) }), Poller).length, status).toBe(polls);
    }
  });

  it('an unknown or malformed id is a 404', async () => {
    state.token = tokens.vic!;
    for (const id of ['nope', '00000000-0000-4000-8000-000000000000']) await expect(Detail({ params: Promise.resolve({ id }) })).rejects.toBeInstanceOf(NotFound);
  });
});

describe('list, audit and header', () => {
  it('waiting requests come first; only admins see the count', async () => {
    const id = await make('ana');
    await force(id, 'awaiting_approval');
    for (const who of ['vic', 'ada']) {
      state.token = tokens[who]!;
      const tree = await List({ searchParams: Promise.resolve({}) });
      const tables = findAll(tree, ResponseTable);
      expect((tables[0]!.props.items as { id: string }[]).map((r) => r.id)).toEqual([id]);
      expect(tables[0]!.props.expires).toBe(true);
      expect(findAll(tree, AppHeader)[0]!.props.awaiting).toBe(who === 'ada' ? 1 : undefined);
    }
  });

  it('the audit page lists rows newest first and takes bad filters as "everything"', async () => {
    const id = await make('ana', 'alert');
    state.token = tokens.vic!;
    const tree = await Audit({ searchParams: Promise.resolve({ request: id }) });
    const rows = findAll(tree, 'tr').filter((r) => r.props['data-testid'] === 'audit-row');
    expect(rows.map((r) => r.props['data-event'])).toEqual(['requested']);
    expect(findAll(rows[0], 'td').map((td) => td.props.children)).toContain(users.email('ana'));
    await expect(Audit({ searchParams: Promise.resolve({ event: 'nonsense', request: 'x', before: 'y' }) })).resolves.toBeDefined();
  });
});

describe('Respond on an incident', () => {
  it('analysts and admins get it; for viewers it is absent (drill 3)', async () => {
    for (const [who, n] of [['vic', 0], ['ana', 1], ['ada', 1]] as const) {
      state.token = tokens[who]!;
      const tree = await Story({ params: Promise.resolve({ id: K.id }) });
      expect(findAll(tree, RespondPanel).length, who).toBe(n);
    }
  });
});
