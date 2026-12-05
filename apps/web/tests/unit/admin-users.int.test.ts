// Section 9 "Users", 11 (roles) and 12.2, 12.6, 12.11: /api/admin/users called directly
// (no proxy) as signed out, viewer, analyst and admin, against kubeshield_test as ks_web.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';

useTestSettings({ LOGIN_GLOBAL_MAX_FAILURES: '10000' });

const route = await import('../../app/api/admin/users/route');
const session = await import('../../app/api/session/route');
const { apiSession } = await import('../../lib/auth/guard');
const { db } = await import('../../lib/db');

const PW = 'correct horse battery';
let admin: pg.Pool;
let users: TestUsers;
const ids: Record<string, string> = {};
const cookies: Record<string, string> = {};

async function signIn(name: string): Promise<string> {
  const r = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email(name), password: PW } }));
  expect(r.status, `sign in ${name}`).toBe(200);
  return sessionFrom(r)!;
}

const call = (method: 'GET' | 'POST' | 'PATCH', who: string | null, body?: unknown, origin?: string) => {
  const r = req('/api/admin/users', { method, body, cookie: who ? cookies[who] : null, origin });
  return method === 'GET' ? route.GET(r) : method === 'POST' ? route.POST(r) : route.PATCH(r);
};

const auditOf = async (target: string | undefined) =>
  (await admin.query('SELECT actor_id, action, detail FROM user_audit WHERE target_id = $1 ORDER BY id', [target])).rows;

/** Other tests may leave active admins in the shared DB: park them while a last-admin rule runs. */
async function parkOtherAdmins(keep: string[]): Promise<() => Promise<void>> {
  const others = (await admin.query<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND NOT (id = ANY($1))`, [keep])).rows.map((r) => r.id);
  if (others.length) await admin.query(`UPDATE users SET status = 'disabled' WHERE id = ANY($1)`, [others]);
  return async () => {
    if (others.length) await admin.query(`UPDATE users SET status = 'active' WHERE id = ANY($1)`, [others]);
  };
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-admin-test.example');
  for (const [name, role] of [['vic', 'viewer'], ['ana', 'analyst'], ['ada', 'admin'], ['abe', 'admin'], ['tom', 'viewer']] as const) {
    ids[name] = await users.make(name, role);
    cookies[name] = await signIn(name);
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

describe('who can reach /api/admin/users (drill 2)', () => {
  it('signed out: 401 on every method', async () => {
    for (const m of ['GET', 'POST', 'PATCH'] as const) expect((await call(m, null, m === 'GET' ? undefined : {})).status, m).toBe(401);
  });

  it('viewer and analyst: 404 on every method, with the plain not-found body and no user data', async () => {
    for (const who of ['vic', 'ana']) {
      for (const m of ['GET', 'POST', 'PATCH'] as const) {
        const r = await call(m, who, m === 'POST' ? { email: users.email('x'), role: 'admin' } : m === 'PATCH' ? { id: ids.vic, action: 'role', role: 'admin' } : undefined);
        expect(r.status, `${who} ${m}`).toBe(404);
        const text = await r.text();
        expect(JSON.parse(text)).toEqual({ error: { code: 'not_found', message: 'Not found' } });
        expect(text).not.toContain('@');
      }
    }
    // Nothing changed: the viewer did not make themselves admin.
    expect((await admin.query('SELECT role FROM users WHERE id = $1', [ids.vic])).rows[0].role).toBe('viewer');
  });

  it('admin: GET lists users without hashes or sessions', async () => {
    const r = await call('GET', 'ada');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = await r.json();
    const me = body.users.find((u: { email: string }) => u.email === users.email('ada'));
    expect(Object.keys(me).sort()).toEqual(['created_at', 'email', 'id', 'last_login_at', 'must_change_password', 'role', 'status']);
    expect(JSON.stringify(body)).not.toMatch(/argon2|token|password_hash/);
  });

  it('CSRF: POST and PATCH with a foreign Origin are 403, even for an admin (drill 5)', async () => {
    expect((await call('POST', 'ada', { email: users.email('csrf'), role: 'admin' }, 'https://evil.example')).status).toBe(403);
    expect((await call('PATCH', 'ada', { id: ids.vic, action: 'disable' }, 'https://evil.example')).status).toBe(403);
    expect((await admin.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [users.email('csrf')])).rows[0].n).toBe(0);
  });
});

describe('admin actions, each audited', () => {
  it('add: one-time password returned once, user must change it, audit row', async () => {
    const r = await call('POST', 'ada', { email: `  ${users.email('Newbie').toUpperCase()} `, role: 'analyst' });
    expect(r.status).toBe(201);
    const body = await r.json();
    expect(body.email).toBe(users.email('newbie'));
    expect(body.one_time_password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    const u = (await admin.query('SELECT id, role, must_change_password, password_hash FROM users WHERE email = $1', [users.email('newbie')])).rows[0];
    expect(u).toMatchObject({ role: 'analyst', must_change_password: true });
    expect(u.password_hash).not.toContain(body.one_time_password);
    expect(await auditOf(u.id)).toEqual([{ actor_id: ids.ada, action: 'create', detail: { role: 'analyst', via: 'admin_page', one_time_password: true } }]);
    // It works once for sign-in and leads to the forced change.
    const s = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email('newbie'), password: body.one_time_password } }));
    expect(await s.json()).toEqual({ ok: true, next: '/change-password' });
    expect((await call('POST', 'ada', { email: users.email('newbie'), role: 'viewer' })).status).toBe(409);
    for (const bad of [{ email: 'nope', role: 'viewer' }, { email: users.email('z'), role: 'root' }, { email: users.email('z'), role: 'viewer', password: 'x' }]) {
      expect((await call('POST', 'ada', bad)).status).toBe(400);
    }
  });

  it('role change signs the target out everywhere and is audited', async () => {
    const r = await call('PATCH', 'ada', { id: ids.tom, action: 'role', role: 'analyst' });
    expect(await r.json()).toEqual({ ok: true, changed: true, sessionsEnded: 1 });
    expect(((await apiSession(req('/api/x', { cookie: cookies.tom }))) as Response).status).toBe(401);
    expect((await auditOf(ids.tom)).at(-1)).toEqual({ actor_id: ids.ada, action: 'role_change', detail: { from: 'viewer', to: 'analyst', sessions_ended: 1 } });
    const same = await call('PATCH', 'ada', { id: ids.tom, action: 'role', role: 'analyst' });
    expect(await same.json()).toEqual({ ok: true, changed: false, sessionsEnded: 0 });
  });

  it('disable ends the target\'s sessions at once (drill 4); enable lets them back in', async () => {
    cookies.tom = await signIn('tom');
    expect(await apiSession(req('/api/x', { cookie: cookies.tom }))).not.toBeInstanceOf(Response);
    expect(await (await call('PATCH', 'ada', { id: ids.tom, action: 'disable' })).json()).toEqual({ ok: true, changed: true, sessionsEnded: 1 });
    expect(((await apiSession(req('/api/x', { cookie: cookies.tom }))) as Response).status).toBe(401);
    const blocked = await session.POST(req('/api/session', { method: 'POST', body: { email: users.email('tom'), password: PW } }));
    expect(blocked.status).toBe(401);
    expect((await call('PATCH', 'ada', { id: ids.tom, action: 'enable' })).status).toBe(200);
    cookies.tom = await signIn('tom');
    const actions = (await auditOf(ids.tom)).map((a) => a.action);
    expect(actions.slice(-2)).toEqual(['disable', 'enable']);
  });

  it('sign out everywhere', async () => {
    const second = await signIn('tom');
    expect(await (await call('PATCH', 'ada', { id: ids.tom, action: 'logout_all' })).json()).toEqual({ ok: true, sessionsEnded: 2 });
    for (const c of [cookies.tom!, second]) expect(((await apiSession(req('/api/x', { cookie: c }))) as Response).status).toBe(401);
    expect((await auditOf(ids.tom)).at(-1)).toEqual({ actor_id: ids.ada, action: 'logout_all', detail: { sessions_ended: 2 } });
  });

  it('bad PATCH bodies are 400; an unknown id is 404', async () => {
    for (const b of [{}, { id: 'x', action: 'disable' }, { id: ids.tom, action: 'delete' }, { id: ids.tom, action: 'role' }, { id: ids.tom, action: 'disable', extra: 1 }]) {
      expect((await call('PATCH', 'ada', b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await call('PATCH', 'ada', { id: '00000000-0000-4000-8000-000000000000', action: 'disable' })).status).toBe(404);
  });
});

describe('admin safety (section 12.11)', () => {
  it('an admin cannot disable or demote themselves', async () => {
    const d = await call('PATCH', 'ada', { id: ids.ada, action: 'disable' });
    expect(d.status).toBe(409);
    expect((await d.json()).error.message).toBe('You cannot disable yourself');
    const r = await call('PATCH', 'ada', { id: ids.ada, action: 'role', role: 'viewer' });
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe('You cannot change your own role');
    expect((await admin.query('SELECT role, status FROM users WHERE id = $1', [ids.ada])).rows[0]).toEqual({ role: 'admin', status: 'active' });
  });

  it('the last active admin can be neither demoted nor disabled', async () => {
    const restore = await parkOtherAdmins([ids.ada!, ids.abe!]);
    try {
      // Two admins: ada demotes abe, fine. Now ada is the last one.
      expect((await call('PATCH', 'ada', { id: ids.abe, action: 'role', role: 'viewer' })).status).toBe(200);
      // abe was signed out by the role change; make abe admin again through ada, then disable ada via abe.
      expect((await call('PATCH', 'ada', { id: ids.abe, action: 'role', role: 'admin' })).status).toBe(200);
      cookies.abe = await signIn('abe');
      expect((await call('PATCH', 'abe', { id: ids.ada, action: 'disable' })).status).toBe(200);
      // abe is now the only active admin; ada is disabled. Re-enabling ada is allowed...
      expect((await call('PATCH', 'abe', { id: ids.ada, action: 'enable' })).status).toBe(200);
      // ...and with ada (re-signed-in) and abe both admins, ada cannot be made the cause of zero admins:
      cookies.ada = await signIn('ada');
      await admin.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [ids.abe]); // abe gone (outside the app)
      const last = await call('PATCH', 'ada', { id: ids.ada, action: 'role', role: 'viewer' });
      expect(last.status).toBe(409);
      // A disabled admin is not counted, so demoting abe (disabled) is allowed while ada stays the last active one.
      expect((await call('PATCH', 'ada', { id: ids.abe, action: 'role', role: 'viewer' })).status).toBe(200);
    } finally {
      await restore();
    }
  });

  it('the last-admin check holds when two admins act at the same moment', async () => {
    await admin.query(`UPDATE users SET role = 'admin', status = 'active' WHERE id = ANY($1)`, [[ids.ada, ids.abe]]);
    const restore = await parkOtherAdmins([ids.ada!, ids.abe!]);
    try {
      cookies.ada = await signIn('ada');
      cookies.abe = await signIn('abe');
      // Each tries to disable the other at once: exactly one may win.
      const [a, b] = await Promise.all([call('PATCH', 'ada', { id: ids.abe, action: 'disable' }), call('PATCH', 'abe', { id: ids.ada, action: 'disable' })]);
      const statuses = [a.status, b.status].sort();
      expect(statuses[0]).toBe(200);
      expect([401, 409]).toContain(statuses[1]); // refused by the rule, or the loser was already signed out
      const active = (await admin.query(`SELECT count(*)::int AS n FROM users WHERE id = ANY($1) AND status = 'active'`, [[ids.ada, ids.abe]])).rows[0].n;
      expect(active).toBe(1);
    } finally {
      await restore();
    }
  });

  it('every change to a user is in user_audit with an admin as actor', async () => {
    const rows = (await admin.query('SELECT actor_id, action FROM user_audit WHERE target_id = ANY($1)', [Object.values(ids)])).rows;
    expect(rows.length).toBeGreaterThanOrEqual(10);
    for (const r of rows) expect([ids.ada, ids.abe]).toContain(r.actor_id);
  });
});
