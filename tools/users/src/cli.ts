// npm run users:create -- --email you@example.com --role admin [--generate | --password-stdin]
// npm run users:list
// npm run users:disable -- --email someone@example.com
//
// A password is never taken as an argument (it would land in shell history): it is read
// with a hidden prompt (asked twice), piped on stdin with --password-stdin, or generated
// with --generate (printed once; the user must change it at first sign-in).
// Connects as ks_web through WEB_DATABASE_URL. Never prints a hash or a password except
// the one generated one-time password.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { hashPassword, oneTimePassword } from './password.js';
import { isRole, normalizeEmail, passwordProblem, ROLES } from './policy.js';
import { hiddenPrompt, readStdinLine } from './prompt.js';
import { createUser, disableUser, listUsers, UserError } from './store.js';

const [command, ...rest] = process.argv.slice(2);

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function pool(): pg.Pool {
  const url = process.env.WEB_DATABASE_URL;
  if (!url) fail('WEB_DATABASE_URL is not set. Run npm run env:init, then npm run db:migrate.');
  return new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
}

async function create(): Promise<void> {
  const { values } = parseArgs({
    args: rest,
    options: { email: { type: 'string' }, role: { type: 'string' }, generate: { type: 'boolean' }, 'password-stdin': { type: 'boolean' } },
    strict: true,
  });
  if (!isRole(values.role)) fail(`--role must be one of: ${ROLES.join(', ')}`);
  let rawEmail = values.email;
  if (!rawEmail) {
    if (!process.stdin.isTTY) fail('--email is required when there is no terminal');
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    rawEmail = await rl.question('Email: ');
    rl.close();
  }
  const email = normalizeEmail(rawEmail);
  if (!email) fail('that does not look like an email address');
  if (values.generate && values['password-stdin']) fail('use either --generate or --password-stdin, not both');

  let password: string;
  let generated = false;
  if (values.generate) {
    password = oneTimePassword();
    generated = true;
  } else if (values['password-stdin']) {
    password = await readStdinLine();
  } else {
    password = await hiddenPrompt('Password (12 to 128 characters, not shown): ');
    const again = await hiddenPrompt('Same password again: ');
    if (again !== password) fail('the two passwords differ; nothing was created');
  }
  const problem = passwordProblem(password);
  if (problem) fail(`password ${problem}; nothing was created`);

  const p = pool();
  try {
    const id = await createUser(p, { email, role: values.role, passwordHash: await hashPassword(password), mustChange: generated });
    console.log(`Created ${values.role} ${email} (id ${id}).`);
    if (generated) {
      console.log(`One-time password (shown once, must be changed at first sign-in): ${password}`);
    }
  } finally {
    await p.end();
  }
}

async function list(): Promise<void> {
  if (rest.length) fail('users:list takes no arguments');
  const p = pool();
  try {
    const rows = await listUsers(p);
    if (rows.length === 0) {
      console.log('No users yet. Create the first admin: npm run users:create -- --email you@example.com --role admin');
      return;
    }
    console.table(
      rows.map((r) => ({
        email: r.email,
        role: r.role,
        status: r.status,
        'must change password': r.must_change_password ? 'yes' : '',
        created: r.created_at.toISOString().slice(0, 16).replace('T', ' '),
        'last sign-in': r.last_login_at ? r.last_login_at.toISOString().slice(0, 16).replace('T', ' ') : 'never',
      })),
    );
  } finally {
    await p.end();
  }
}

async function disable(): Promise<void> {
  const { values } = parseArgs({ args: rest, options: { email: { type: 'string' } }, strict: true });
  const email = values.email ? normalizeEmail(values.email) : null;
  if (!email) fail('--email is required');
  const p = pool();
  try {
    const r = await disableUser(p, email);
    console.log(r === 'already' ? `${email} was already disabled.` : `Disabled ${email} and ended all of their sessions.`);
  } finally {
    await p.end();
  }
}

try {
  if (command === 'create') await create();
  else if (command === 'list') await list();
  else if (command === 'disable') await disable();
  else fail('usage: users <create|list|disable> [options]');
} catch (err) {
  if (err instanceof UserError) fail(err.message);
  // Driver messages can quote data: print only the class and SQLSTATE code.
  const e = err as { name?: string; code?: string; message?: string };
  if (e?.code?.startsWith('ERR_PARSE_ARGS')) fail(e.message ?? 'bad arguments');
  fail(`users ${command} failed: ${e?.name ?? 'Error'}${e?.code ? ` ${e.code}` : ''}`);
}
