// Section 12.2: every page checks the session and role ITSELF. The page components are
// called directly (no proxy in front) as: signed out, viewer, analyst, admin, and a user
// whose password change is pending. next/headers and next/navigation are replaced by small
// fakes: redirect() and notFound() throw markers the test reads.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';
import { fakeApi } from './fake-api';

useTestSettings({ LOGIN_IP_MAX_FAILURES: '10000' });

const state = { token: null as string | null, path: '/' };

class Redirect extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}
class NotFound extends Error {}

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'ks_session' && state.token ? { value: state.token } : undefined) }),
  headers: async () => new Headers({ 'x-ks-path': state.path }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Redirect(to);
  },
  notFound: () => {
    throw new NotFound();
  },
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => state.path,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const session = await import('../../app/api/session/route');
const { db } = await import('../../lib/db');

const KILL_CHAIN = '2052edc6-5a2e-4a6b-8e57-ed48abb7717e';
type PageFn = (props: never) => Promise<unknown>;
interface PageCase {
  name: string;
  path: string;
  load: () => Promise<{ default: unknown }>;
  props?: unknown;
  /** Least role that may see it. */
  min: 'viewer' | 'admin';
}

const PAGES: PageCase[] = [
  { name: 'signed-in layout', path: '/app/incidents', load: () => import('../../app/app/layout'), props: { children: null }, min: 'viewer' },
  { name: 'incidents', path: '/app/incidents', load: () => import('../../app/app/incidents/page'), props: { searchParams: Promise.resolve({}) }, min: 'viewer' },
  { name: 'incident story', path: `/app/incidents/${KILL_CHAIN}`, load: () => import('../../app/app/incidents/[id]/page'), props: { params: Promise.resolve({ id: KILL_CHAIN }) }, min: 'viewer' },
  { name: 'process graph', path: `/app/incidents/${KILL_CHAIN}/graph`, load: () => import('../../app/app/incidents/[id]/graph/page'), props: { params: Promise.resolve({ id: KILL_CHAIN }), searchParams: Promise.resolve({}) }, min: 'viewer' },
  { name: 'responses', path: '/app/responses', load: () => import('../../app/app/responses/page'), props: { searchParams: Promise.resolve({}) }, min: 'viewer' },
  // The response page of an id nobody has: still the session check first, then 404.
  { name: 'audit', path: '/app/audit', load: () => import('../../app/app/audit/page'), props: { searchParams: Promise.resolve({}) }, min: 'viewer' },
  { name: 'users (admin)', path: '/app/admin/users', load: () => import('../../app/app/admin/users/page'), min: 'admin' },
];

let admin: pg.Pool;
let users: TestUsers;
const tokens: Record<string, string> = {};

async function render(p: PageCase, who: string | null): Promise<{ kind: 'ok' } | { kind: 'redirect'; to: string } | { kind: 'notFound' }> {
  state.token = who ? tokens[who]! : null;
  state.path = p.path;
  const mod = await p.load();
  try {
    await (mod.default as PageFn)((p.props ?? {}) as never);
    return { kind: 'ok' };
  } catch (e) {
    if (e instanceof Redirect) return { kind: 'redirect', to: e.to };
    if (e instanceof NotFound) return { kind: 'notFound' };
    throw e;
  }
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-pages-test.example');
  for (const [name, role, mustChange] of [['vic', 'viewer', false], ['ana', 'analyst', false], ['ada', 'admin', false], ['pen', 'admin', true]] as const) {
    await users.make(name, role, { mustChange });
    const r = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email(name), password: 'correct horse battery' } }));
    tokens[name] = sessionFrom(r)!.split('=')[1]!;
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

describe('every signed-in page as every kind of visitor', () => {
  for (const p of PAGES) {
    it(`${p.name}: signed out -> /login?next=<its path>`, async () => {
      expect(await render(p, null)).toEqual({ kind: 'redirect', to: `/login?next=${encodeURIComponent(p.path)}` });
    });
    for (const who of ['vic', 'ana', 'ada'] as const) {
      const allowed = p.min === 'viewer' || who === 'ada';
      it(`${p.name}: ${who === 'vic' ? 'viewer' : who === 'ana' ? 'analyst' : 'admin'} -> ${allowed ? 'page' : '404'}`, async () => {
        expect(await render(p, who)).toEqual(allowed ? { kind: 'ok' } : { kind: 'notFound' });
      });
    }
    it(`${p.name}: password change pending -> /change-password`, async () => {
      expect(await render(p, 'pen')).toEqual({ kind: 'redirect', to: '/change-password' });
    });
  }

  it('a signed-out visitor never gets a ?next= outside the app', async () => {
    const p = { ...PAGES[1]!, path: '//evil.example' };
    expect(await render(p, null)).toEqual({ kind: 'redirect', to: `/login?next=${encodeURIComponent('/app/incidents')}` });
  });
});

describe('the sign-in and change-password pages', () => {
  const login: PageCase = { name: 'login', path: '/login', load: () => import('../../app/login/page'), props: { searchParams: Promise.resolve({ next: '//evil.example' }) }, min: 'viewer' };
  const change: PageCase = { name: 'change password', path: '/change-password', load: () => import('../../app/change-password/page'), min: 'viewer' };

  it('/login: shown when signed out; signed in -> incidents (or the pending change)', async () => {
    expect(await render(login, null)).toEqual({ kind: 'ok' });
    expect(await render(login, 'vic')).toEqual({ kind: 'redirect', to: '/app/incidents' });
    expect(await render(login, 'pen')).toEqual({ kind: 'redirect', to: '/change-password' });
  });

  it('/change-password: needs a session; open to a pending change', async () => {
    expect(await render(change, null)).toEqual({ kind: 'redirect', to: `/login?next=${encodeURIComponent('/app/incidents')}` });
    expect(await render(change, 'pen')).toEqual({ kind: 'ok' });
    expect(await render(change, 'vic')).toEqual({ kind: 'ok' });
  });
});

export { KILL_CHAIN };
