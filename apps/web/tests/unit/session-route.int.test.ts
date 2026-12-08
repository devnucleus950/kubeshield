// Section 11 and 12.3 to 12.7, 12.12: sign-in, lockout, expiry, sign-out and sign-out
// everywhere, through the REAL route handlers called directly (no proxy in front),
// connected as ks_web to kubeshield_test.
//
// Time: each scenario fakes Date (only Date) at its own far-future instant, so the
// windows never overlap with each other or with rows other tests left behind.
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';

useTestSettings({ LOGIN_MAX_FAILURES: '5', LOGIN_WINDOW_MINUTES: '15', LOGIN_IP_MAX_FAILURES: '20', LOGIN_GLOBAL_WARN_FAILURES: '25', WEB_TRUSTED_PROXIES: '10.9.9.9', SESSION_TTL_HOURS: '12', SESSION_IDLE_MINUTES: '120' });

const session = await import('../../app/api/session/route');
const password = await import('../../app/api/password/route');
const { apiSession } = await import('../../lib/auth/guard');
const { dummyStats } = await import('../../lib/auth/password');
const { deleteUserSessions } = await import('../../lib/auth/session');
const { db } = await import('../../lib/db');

let admin: pg.Pool;
let users: TestUsers;
const PW = 'correct horse battery';
let logs: string[] = [];

/** A unique, far-future instant per scenario (no overlap with other rows). */
let slot = 0;
function freshTime(): Date {
  slot++;
  const t = new Date(Date.UTC(2040 + Math.floor(Math.random() * 50), 0, 1) + slot * 7 * 86_400_000);
  vi.setSystemTime(t);
  return t;
}
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

const signIn = (email: string, pw: string, o: { cookie?: string; origin?: string | null; peer?: string } = {}) =>
  session.POST(req('/api/session', { method: 'POST', body: { email, password: pw }, ...o }));

beforeAll(async () => {
  admin = adminPool();
  users = testUsers(admin, 'web-auth-test.example');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')));
});

afterEach(() => {
  logs = [];
});

afterAll(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

describe('sign-in', () => {
  it('success: 200, cookie flags, only the SHA-256 stored, attempt recorded with the peer address', async () => {
    freshTime();
    const id = await users.make('ann', 'viewer');
    const res = await signIn(users.email('Ann').toUpperCase(), PW, { peer: '127.0.0.7' }); // email case does not matter
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const set = res.headers.get('set-cookie')!;
    expect(set).toMatch(/^ks_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=43200; HttpOnly; SameSite=Lax$/); // no Secure on http
    const token = sessionFrom(res)!.split('=')[1]!;
    const rows = (await admin.query('SELECT token_hash, user_agent, ip, expires_at, created_at FROM sessions WHERE user_id = $1', [id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0].ip).toBe('127.0.0.7');
    expect(rows[0].user_agent).toBe('vitest');
    expect(rows[0].expires_at.getTime() - rows[0].created_at.getTime()).toBe(12 * 3_600_000);
    const att = (await admin.query('SELECT ip, succeeded FROM login_attempts WHERE email = $1', [users.email('ann')])).rows;
    expect(att).toEqual([{ ip: '127.0.0.7', succeeded: true }]);
    expect((await admin.query('SELECT last_login_at FROM users WHERE id = $1', [id])).rows[0].last_login_at).not.toBeNull();
  });

  it('every failure gives the same status and the same body (no account enumeration)', async () => {
    freshTime();
    await users.make('bea', 'viewer');
    await users.make('cid', 'viewer', { status: 'disabled' });
    const bodies = [];
    for (const [email, pw] of [
      [users.email('nobody'), PW], // unknown email
      [users.email('bea'), 'wrong password here'], // wrong password
      [users.email('cid'), PW], // disabled, right password
      [users.email('bea'), 'x'.repeat(500)], // too long to be any stored password
    ] as const) {
      const r = await signIn(email, pw);
      expect(r.status).toBe(401);
      expect(r.headers.get('set-cookie')).toBeNull();
      bodies.push(await r.text());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ error: { code: 'sign_in_failed', message: 'Email or password is wrong' } });
  });

  it('an unknown email still runs one Argon2 verification, taking about as long as a known one', async () => {
    freshTime();
    await users.make('dan', 'viewer');
    const time = async (email: string) => {
      const t0 = performance.now();
      await signIn(email, 'not the password!');
      return performance.now() - t0;
    };
    await time(users.email('dan')); // warm-up (creates the dummy hash once)
    const before = dummyStats.runs;
    const known: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 4; i++) {
      known.push(await time(users.email('dan')));
      unknown.push(await time(users.email(`ghost${i}`)));
    }
    expect(dummyStats.runs - before).toBe(4); // the dummy path ran once per unknown email
    const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
    const ratio = median(unknown) / median(known);
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  });

  it('a new token on every sign-in: the browser\'s previous session is deleted', async () => {
    freshTime();
    const id = await users.make('eve', 'viewer');
    const first = sessionFrom(await signIn(users.email('eve'), PW))!;
    const second = sessionFrom(await signIn(users.email('eve'), PW, { cookie: first }))!;
    expect(second).not.toBe(first);
    expect((await admin.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [id])).rows[0].n).toBe(1);
    expect(await apiSession(req('/api/x', { cookie: first }))).toBeInstanceOf(Response);
    expect(await apiSession(req('/api/x', { cookie: second }))).toHaveProperty('email', users.email('eve'));
  });

  it('CSRF: a foreign or missing Origin is 403 before anything else (section 12.6)', async () => {
    freshTime();
    await users.make('fay', 'viewer');
    for (const origin of ['https://evil.example', 'http://localhost:3000', 'null', null]) {
      const r = await signIn(users.email('fay'), PW, { origin });
      expect(r.status, String(origin)).toBe(403);
      expect(r.headers.get('set-cookie')).toBeNull();
    }
    expect((await admin.query('SELECT count(*)::int AS n FROM login_attempts WHERE email = $1', [users.email('fay')])).rows[0].n).toBe(0);
  });

  it('bad bodies are 400 with the generic words', async () => {
    for (const body of ['not json', '{"email":"a@b.c"}', '{"email":"a@b.c","password":"x","extra":1}', '[]']) {
      const r = await session.POST(req('/api/session', { method: 'POST', body }));
      expect(r.status).toBe(400);
      expect((await r.json()).error.message).toBe('Email or password is wrong');
    }
  });

  it('never logs the password, the token, the cookie or the body (section 12.12)', async () => {
    freshTime();
    await users.make('gil', 'viewer');
    logs = [];
    const ok = await signIn(users.email('gil'), PW);
    const bad = await signIn(users.email('gil'), 'hunter2 hunter2 hunter2');
    const token = sessionFrom(ok)!.split('=')[1]!;
    await session.DELETE(req('/api/session', { method: 'DELETE', cookie: sessionFrom(ok) }));
    expect(bad.status).toBe(401);
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(PW);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain(token);
    expect(all).not.toContain(createHash('sha256').update(token).digest('hex'));
    expect(all).not.toContain('ks_session');
    expect(all).not.toContain(users.email('gil'));
  });
});

describe('lockout (section 11 step 2, drill 1)', () => {
  it('the 6th attempt after 5 failures is refused WITHOUT checking the password, then works after the window', async () => {
    freshTime();
    await users.make('hal', 'viewer');
    for (let i = 0; i < 5; i++) expect((await signIn(users.email('hal'), `wrong password ${i}`)).status).toBe(401);
    const runs = dummyStats.runs;
    const attempts = async () => (await admin.query('SELECT count(*)::int AS n FROM login_attempts WHERE email = $1', [users.email('hal')])).rows[0].n;
    const before = await attempts();
    const t0 = performance.now();
    const sixth = await signIn(users.email('hal'), PW); // even the RIGHT password
    const ms = performance.now() - t0;
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toEqual({ error: { code: 'too_many_attempts', message: 'Too many attempts. Try again in 15 minutes.', retry_after_minutes: 15 } });
    expect(sixth.headers.get('retry-after')).toBe('900');
    expect(sixth.headers.get('set-cookie')).toBeNull();
    expect(await attempts()).toBe(before); // a refused attempt is not recorded
    expect(dummyStats.runs).toBe(runs);
    expect(ms).toBeLessThan(200); // no Argon2 ran

    advance(10 * 60_000);
    const later = await signIn(users.email('hal'), PW);
    expect(later.status).toBe(429);
    expect((await later.json()).error.message).toBe('Too many attempts. Try again in 5 minutes.');

    advance(5 * 60_000 + 1000);
    expect((await signIn(users.email('hal'), PW)).status).toBe(200);
  });

  it('a successful sign-in resets the count for that email', async () => {
    freshTime();
    await users.make('ida', 'viewer');
    for (let i = 0; i < 4; i++) await signIn(users.email('ida'), 'wrong password!!');
    expect((await signIn(users.email('ida'), PW)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await signIn(users.email('ida'), 'wrong password!!')).status).toBe(401);
    expect((await signIn(users.email('ida'), PW)).status).toBe(200);
  });

  it('per address (drill 13): the 21st attempt from one address is refused, a second address still works', async () => {
    freshTime();
    await users.make('jo', 'viewer');
    for (let i = 0; i < 20; i++) expect((await signIn(users.email(`spray${i}`), 'some password', { peer: '127.0.0.1' })).status).toBe(401);
    const refused = await signIn(users.email('jo'), PW, { peer: '127.0.0.1' });
    expect(refused.status).toBe(429);
    expect((await refused.json()).error.message).toBe('Too many attempts. Try again in 15 minutes.');
    expect((await signIn(users.email('jo'), PW, { peer: '::ffff:127.0.0.1' })).status).toBe(429); // same address, mapped form
    expect((await signIn(users.email('jo'), PW, { peer: '127.0.0.2' })).status).toBe(200);
    advance(15 * 60_000 + 1000);
    expect((await signIn(users.email('jo'), PW, { peer: '127.0.0.1' })).status).toBe(200);
  });

  it('a success from the address does not reset its count', async () => {
    freshTime();
    await users.make('kay', 'viewer');
    for (let i = 0; i < 19; i++) await signIn(users.email(`g${i}`), 'some password', { peer: '127.0.0.3' });
    expect((await signIn(users.email('kay'), PW, { peer: '127.0.0.3' })).status).toBe(200);
    expect((await signIn(users.email('g19'), 'some password', { peer: '127.0.0.3' })).status).toBe(401);
    expect((await signIn(users.email('kay'), PW, { peer: '127.0.0.3' })).status).toBe(429);
  });

  it('all emails together only warns: 30 failures from many addresses block nobody', async () => {
    freshTime();
    await users.make('lee', 'viewer');
    logs = [];
    for (let i = 0; i < 30; i++) expect((await signIn(users.email(`w${i}`), 'some password', { peer: `10.0.1.${i + 1}` })).status).toBe(401);
    const warnings = logs.filter((l) => l.includes('many_failed_sign_ins'));
    expect(warnings).toHaveLength(6); // failures 25 to 30
    expect(warnings[0]).toContain('nobody is blocked');
    expect((await signIn(users.email('lee'), PW, { peer: '10.0.2.1' })).status).toBe(200);
  });

  it('X-Forwarded-For is ignored from an untrusted address and believed from a trusted proxy', async () => {
    freshTime();
    await users.make('mo', 'viewer');
    const from = (email: string, peer: string, forwarded: string) =>
      session.POST(req('/api/session', { method: 'POST', body: { email, password: 'some password' }, peer, headers: { 'x-forwarded-for': forwarded } }));
    // Untrusted: a different forged address every time changes nothing.
    for (let i = 0; i < 20; i++) expect((await from(users.email(`f${i}`), '10.1.1.1', `203.0.113.${i + 1}`)).status).toBe(401);
    expect((await from(users.email('f20'), '10.1.1.1', '198.51.100.1')).status).toBe(429);
    const stored = await admin.query('SELECT DISTINCT ip FROM login_attempts WHERE email = $1', [users.email('f0')]);
    expect(stored.rows).toEqual([{ ip: '10.1.1.1' }]);
    // Trusted proxy: the address it reports is the one counted.
    expect((await from(users.email('mo'), '10.9.9.9', '1.2.3.4, 203.0.113.77')).status).toBe(401);
    const viaProxy = await admin.query('SELECT ip FROM login_attempts WHERE email = $1', [users.email('mo')]);
    expect(viaProxy.rows).toEqual([{ ip: '203.0.113.77' }]);
  });
});

describe('sessions: expiry, idle, sign-out, sign-out everywhere', () => {
  it('absolute expiry after SESSION_TTL_HOURS, even when active', async () => {
    freshTime();
    await users.make('kit', 'viewer');
    const c = sessionFrom(await signIn(users.email('kit'), PW))!;
    for (let h = 0; h < 11; h++) {
      advance(60 * 60_000);
      expect(await apiSession(req('/api/x', { cookie: c })), `hour ${h + 1}`).not.toBeInstanceOf(Response);
    }
    advance(60 * 60_000);
    const r = (await apiSession(req('/api/x', { cookie: c }))) as Response;
    expect(r.status).toBe(401);
  });

  it('idle expiry after SESSION_IDLE_MINUTES without a request; the row is deleted', async () => {
    freshTime();
    const id = await users.make('lou', 'viewer');
    const c = sessionFrom(await signIn(users.email('lou'), PW))!;
    advance(119 * 60_000);
    expect(await apiSession(req('/api/x', { cookie: c }))).not.toBeInstanceOf(Response); // touches last_seen_at
    advance(119 * 60_000);
    expect(await apiSession(req('/api/x', { cookie: c }))).not.toBeInstanceOf(Response);
    advance(121 * 60_000);
    expect(((await apiSession(req('/api/x', { cookie: c }))) as Response).status).toBe(401);
    expect((await admin.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [id])).rows[0].n).toBe(0);
  });

  it('last_seen_at moves at most once a minute', async () => {
    freshTime();
    const id = await users.make('max', 'viewer');
    const c = sessionFrom(await signIn(users.email('max'), PW))!;
    const seen = async () => (await admin.query('SELECT last_seen_at FROM sessions WHERE user_id = $1', [id])).rows[0].last_seen_at.getTime();
    const t0 = await seen();
    advance(30_000);
    await apiSession(req('/api/x', { cookie: c }));
    expect(await seen()).toBe(t0);
    advance(31_000);
    await apiSession(req('/api/x', { cookie: c }));
    expect(await seen()).toBe(t0 + 61_000);
  });

  it('sign-out deletes the row and clears the cookie; the copied cookie is refused afterwards (drill 3)', async () => {
    freshTime();
    const id = await users.make('ned', 'viewer');
    const c = sessionFrom(await signIn(users.email('ned'), PW))!;
    const out = await session.DELETE(req('/api/session', { method: 'DELETE', cookie: c }));
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toBe('ks_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
    expect((await admin.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [id])).rows[0].n).toBe(0);
    expect(((await apiSession(req('/api/x', { cookie: c }))) as Response).status).toBe(401);
    expect((await session.DELETE(req('/api/session', { method: 'DELETE', cookie: c }))).status).toBe(401);
    expect((await session.DELETE(req('/api/session', { method: 'DELETE', cookie: c, origin: 'https://evil.example' }))).status).toBe(403);
  });

  it('sign out everywhere ends every session of that user only', async () => {
    freshTime();
    const id = await users.make('ola', 'viewer');
    await users.make('pip', 'viewer');
    const a = sessionFrom(await signIn(users.email('ola'), PW))!;
    const b = sessionFrom(await signIn(users.email('ola'), PW))!;
    const other = sessionFrom(await signIn(users.email('pip'), PW))!;
    expect(await deleteUserSessions(db(), id)).toBe(2);
    expect(await apiSession(req('/api/x', { cookie: a }))).toBeInstanceOf(Response);
    expect(await apiSession(req('/api/x', { cookie: b }))).toBeInstanceOf(Response);
    expect(await apiSession(req('/api/x', { cookie: other }))).not.toBeInstanceOf(Response);
  });

  it('a user disabled while signed in is refused on the next request (drill 4)', async () => {
    freshTime();
    const id = await users.make('quin', 'viewer');
    const c = sessionFrom(await signIn(users.email('quin'), PW))!;
    expect(await apiSession(req('/api/x', { cookie: c }))).not.toBeInstanceOf(Response);
    await admin.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [id]);
    expect(((await apiSession(req('/api/x', { cookie: c }))) as Response).status).toBe(401);
  });

  it('garbage cookies are simply "signed out"', async () => {
    for (const c of ['ks_session=', 'ks_session=abc', `ks_session=${'A'.repeat(43)}`, `ks_session=${'A'.repeat(500)}`, 'other=1']) {
      expect(((await apiSession(req('/api/x', { cookie: c }))) as Response).status).toBe(401);
    }
  });
});

describe('password change and the forced change after a one-time password', () => {
  it('pending change: other API routes answer 403 until it is done; then other sessions end, audit row written', async () => {
    freshTime();
    const id = await users.make('rae', 'viewer', { mustChange: true });
    const r = await signIn(users.email('rae'), PW);
    expect(await r.json()).toEqual({ ok: true, next: '/change-password' });
    const c = sessionFrom(r)!;
    const other = sessionFrom(await signIn(users.email('rae'), PW))!;
    const blocked = (await apiSession(req('/api/x', { cookie: c }))) as Response;
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error.code).toBe('password_change_required');

    const change = (body: unknown, o: { origin?: string } = {}) => password.POST(req('/api/password', { method: 'POST', body, cookie: c, ...o }));
    expect((await change({ current: PW, next: 'a brand new password' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await change({ current: 'wrong wrong wrong', next: 'a brand new password' })).status).toBe(400);
    expect((await (await change({ current: PW, next: 'password1234' })).json()).error.code).toBe('weak_password');
    expect((await (await change({ current: PW, next: 'short' })).json()).error.code).toBe('weak_password');
    expect((await (await change({ current: PW, next: PW })).json()).error.code).toBe('same_password');
    const ok = await change({ current: PW, next: 'a brand new password' });
    expect(ok.status).toBe(200);

    expect(await apiSession(req('/api/x', { cookie: c }))).toHaveProperty('mustChangePassword', false);
    expect(((await apiSession(req('/api/x', { cookie: other }))) as Response).status).toBe(401);
    const audit = (await admin.query(`SELECT actor_id, action, detail FROM user_audit WHERE target_id = $1`, [id])).rows;
    expect(audit).toEqual([{ actor_id: id, action: 'password_change', detail: { other_sessions_ended: 1 } }]);
    expect((await signIn(users.email('rae'), PW)).status).toBe(401);
    expect((await signIn(users.email('rae'), 'a brand new password')).status).toBe(200);
  });

  it('signed out: 401', async () => {
    expect((await password.POST(req('/api/password', { method: 'POST', body: { current: 'a', next: 'b' } }))).status).toBe(401);
  });
});
