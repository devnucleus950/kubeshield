// The users CLI's store, connected as ks_web to kubeshield_test, plus the grants of the
// ks_web role itself: it can use the four auth tables as section 11 says and nothing
// else, in particular it cannot read events, detections or incidents.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDatabase } from '@kubeshield/shared';
import { createUser, disableUser, listUsers, UserError } from './store.js';
import { hashPassword } from './password.js';

const TEST_DB = 'kubeshield_test';
const tag = randomUUID().slice(0, 8);
const email = (name: string) => `${name}-${tag}@users-test.example`;

let admin: pg.Pool;
let web: pg.Pool;
let hash: string;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: withDatabase(process.env.DATABASE_URL!, TEST_DB), max: 2 });
  web = new pg.Pool({ connectionString: withDatabase(process.env.WEB_DATABASE_URL!, TEST_DB), max: 2 });
  hash = await hashPassword('a long test password');
});

afterAll(async () => {
  const ids = (await admin.query<{ id: string }>('SELECT id FROM users WHERE email LIKE $1', [`%-${tag}@users-test.example`])).rows.map((r) => r.id);
  if (ids.length) {
    await admin.query('DELETE FROM user_audit WHERE target_id = ANY($1) OR actor_id = ANY($1)', [ids]);
    await admin.query('DELETE FROM users WHERE id = ANY($1)', [ids]);
  }
  await admin.query('DELETE FROM login_attempts WHERE email LIKE $1', [`%-${tag}@users-test.example`]);
  await web.end();
  await admin.end();
});

/** Makes sure no OTHER active admin exists in the shared test DB while a last-admin check runs. */
async function onlyAdmin(id: string): Promise<string[]> {
  const others = (await admin.query<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND id <> $1`, [id])).rows.map((r) => r.id);
  if (others.length) await admin.query(`UPDATE users SET status = 'disabled' WHERE id = ANY($1)`, [others]);
  return others;
}

describe('users store (as ks_web)', () => {
  it('create writes the user and a create audit row; the email must be unique', async () => {
    const id = await createUser(web, { email: email('ada'), role: 'admin', passwordHash: hash, mustChange: false });
    const u = (await admin.query('SELECT email, role, status, must_change_password, password_hash FROM users WHERE id = $1', [id])).rows[0];
    expect(u).toMatchObject({ email: email('ada'), role: 'admin', status: 'active', must_change_password: false });
    expect(u.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    const audit = (await admin.query('SELECT actor_id, action, detail FROM user_audit WHERE target_id = $1', [id])).rows;
    expect(audit).toEqual([{ actor_id: null, action: 'create', detail: { role: 'admin', via: 'cli', one_time_password: false } }]);
    await expect(createUser(web, { email: email('ada'), role: 'viewer', passwordHash: hash, mustChange: false })).rejects.toThrow(UserError);
  });

  it('the database refuses an upper-case email even if code forgot to lower-case it', async () => {
    await expect(admin.query(`INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'viewer')`, [email('Bob'), hash])).rejects.toThrow(/check/i);
  });

  it('list never returns password hashes', async () => {
    const rows = await listUsers(web);
    const mine = rows.find((r) => r.email === email('ada'));
    expect(mine).toBeDefined();
    expect(Object.keys(mine!)).not.toContain('password_hash');
  });

  it('disable ends every session and is audited; disabling twice is a no-op', async () => {
    const id = await createUser(web, { email: email('carl'), role: 'viewer', passwordHash: hash, mustChange: true });
    for (let i = 0; i < 2; i++) {
      await admin.query(`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')`, [id, randomUUID().replace(/-/g, '').repeat(2)]);
    }
    expect(await disableUser(web, email('carl'))).toBe('disabled');
    expect((await admin.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = $1', [id])).rows[0].n).toBe(0);
    expect((await admin.query('SELECT status FROM users WHERE id = $1', [id])).rows[0].status).toBe('disabled');
    const audit = (await admin.query(`SELECT detail FROM user_audit WHERE target_id = $1 AND action = 'disable'`, [id])).rows;
    expect(audit).toEqual([{ detail: { via: 'cli', sessions_ended: 2 } }]);
    expect(await disableUser(web, email('carl'))).toBe('already');
    await expect(disableUser(web, email('nobody'))).rejects.toThrow('no user with that email');
  });

  it('the last active admin cannot be disabled', async () => {
    const id = (await admin.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email('ada')])).rows[0]!.id;
    const others = await onlyAdmin(id);
    try {
      await expect(disableUser(web, email('ada'))).rejects.toThrow(/last active admin/);
      await createUser(web, { email: email('dora'), role: 'admin', passwordHash: hash, mustChange: false });
      expect(await disableUser(web, email('ada'))).toBe('disabled');
    } finally {
      if (others.length) await admin.query(`UPDATE users SET status = 'active' WHERE id = ANY($1)`, [others]);
    }
  });
});

describe('ks_web grants', () => {
  const denied = /permission denied/;

  it('cannot read evidence, incidents or anything outside the auth tables', async () => {
    for (const table of ['events', 'detections', 'incidents', 'incident_detections', 'incident_processes', 'incident_risk_factors', 'detection_outcomes', 'workloads', 'schema_migrations', 'emitted_violations']) {
      await expect(web.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toThrow(denied);
    }
  });

  it('can use sessions and login_attempts fully, users without DELETE, user_audit insert-only', async () => {
    await web.query('INSERT INTO login_attempts (email, ip, succeeded) VALUES ($1, $2, false)', [email('grants'), '127.0.0.1']);
    expect((await web.query('SELECT count(*)::int AS n FROM login_attempts WHERE email = $1', [email('grants')])).rows[0].n).toBe(1);
    await web.query('DELETE FROM login_attempts WHERE email = $1', [email('grants')]);
    await web.query('SELECT id FROM sessions LIMIT 1');
    await web.query('SELECT id FROM users LIMIT 1');
    await expect(web.query('DELETE FROM users WHERE email = $1', [email('nobody')])).rejects.toThrow(denied);
    await expect(web.query('UPDATE user_audit SET detail = $1 WHERE false', ['{}'])).rejects.toThrow(denied);
    await expect(web.query('DELETE FROM user_audit WHERE false')).rejects.toThrow(denied);
    await expect(web.query('TRUNCATE user_audit')).rejects.toThrow(denied);
  });

  it('cannot create tables or roles, and has a 10 s statement timeout', async () => {
    await expect(web.query('CREATE TABLE ks_web_probe (x int)')).rejects.toThrow(denied);
    await expect(web.query('CREATE ROLE ks_web_probe')).rejects.toThrow(denied);
    expect((await web.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('10s');
  });
});

describe('users CLI', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const run = (args: string[], input?: string) =>
    execFileSync(process.execPath, ['--import', 'tsx', 'tools/users/src/cli.ts', ...args], {
      cwd: root,
      input,
      env: { ...process.env, WEB_DATABASE_URL: withDatabase(process.env.WEB_DATABASE_URL!, TEST_DB) },
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  const runFail = (args: string[], input?: string) => {
    try {
      run(args, input);
      return 'exit 0';
    } catch (e) {
      return String((e as { stderr: string }).stderr);
    }
  };

  it('create with --password-stdin, then list; the password is never printed', async () => {
    const out = run(['create', '--email', email('Eve').toUpperCase(), '--role', 'analyst', '--password-stdin'], 'a fine long password\n');
    expect(out).toMatch(new RegExp(`Created analyst ${email('eve')}`));
    expect(out).not.toContain('a fine long password');
    const list = run(['list']);
    expect(list).toContain(email('eve'));
    expect(list).not.toMatch(/argon2/);
  });

  it('--generate prints a one-time password once and sets must_change_password', async () => {
    const out = run(['create', '--email', email('fay'), '--role', 'viewer', '--generate']);
    const m = /One-time password \(shown once, must be changed at first sign-in\): ([A-Za-z0-9_-]{24})/.exec(out);
    expect(m).not.toBeNull();
    const u = (await admin.query('SELECT must_change_password FROM users WHERE email = $1', [email('fay')])).rows[0];
    expect(u.must_change_password).toBe(true);
  });

  it('refuses a password flag, a weak password, a bad role, no terminal without stdin', () => {
    expect(runFail(['create', '--email', email('gus'), '--role', 'admin', '--password', 'x'])).toMatch(/Unknown option '--password'/);
    expect(runFail(['create', '--email', email('gus'), '--role', 'admin', '--password-stdin'], 'password1234\n')).toMatch(/most common passwords/);
    expect(runFail(['create', '--email', email('gus'), '--role', 'root', '--generate'])).toMatch(/--role must be one of/);
    expect(runFail(['create', '--email', email('gus'), '--role', 'admin'], '')).toMatch(/no terminal/);
  });

  it('disable through the CLI', () => {
    expect(run(['disable', '--email', email('fay')])).toMatch(/Disabled .* ended all of their sessions/);
  });
});
