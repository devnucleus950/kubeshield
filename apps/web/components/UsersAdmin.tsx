'use client';
// The admin's table of users and the "add a user" form. Every action calls
// /api/admin/users (same origin) and then re-renders the server page.
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import styles from './UsersAdmin.module.css';

type Role = 'viewer' | 'analyst' | 'admin';
interface User {
  id: string;
  email: string;
  role: Role;
  status: 'active' | 'disabled';
  must_change_password: boolean;
  last_login_at: string | null;
}

const ROLES: Role[] = ['viewer', 'analyst', 'admin'];
const when = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : 'never');

async function call(method: 'POST' | 'PATCH', body: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch('/api/admin/users', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ok: res.ok, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

export function UsersAdmin({ users, selfId }: { users: User[]; selfId: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(body: Record<string, unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    const r = await call('PATCH', body).catch(() => ({ ok: false, data: {} as Record<string, unknown> }));
    const err = (r.data.error as { message?: string } | undefined)?.message;
    setMessage(r.ok ? done : (err ?? 'That did not work. Try again.'));
    setBusy(false);
    router.refresh();
  }

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setMessage(null);
    setCreated(null);
    const r = await call('POST', { email: String(data.get('email') ?? ''), role: String(data.get('role') ?? 'viewer') }).catch(() => ({
      ok: false,
      data: {} as Record<string, unknown>,
    }));
    if (r.ok) {
      setCreated({ email: String(r.data.email), password: String(r.data.one_time_password) });
      form.reset();
      router.refresh();
    } else {
      setMessage((r.data.error as { message?: string } | undefined)?.message ?? 'That did not work. Try again.');
    }
    setBusy(false);
  }

  return (
    <>
      <p className={styles.status} role="status" aria-live="polite">
        {message}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="sr-only">Users who can sign in to KubeShield</caption>
          <thead>
            <tr>
              <th scope="col">email</th>
              <th scope="col">role</th>
              <th scope="col">status</th>
              <th scope="col">last sign-in utc</th>
              <th scope="col">
                <span className="sr-only">actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const self = u.id === selfId;
              return (
                <tr key={u.id} data-status={u.status}>
                  <td className={styles.email}>
                    {u.email}
                    {self ? <span className={styles.tag}>you</span> : null}
                    {u.must_change_password ? <span className={styles.tag}>one-time password</span> : null}
                  </td>
                  <td>
                    <label className="sr-only" htmlFor={`role-${u.id}`}>
                      Role of {u.email}
                    </label>
                    <select
                      id={`role-${u.id}`}
                      className={styles.select}
                      value={u.role}
                      disabled={busy || self}
                      onChange={(e) => act({ id: u.id, action: 'role', role: e.target.value }, `${u.email} is now ${e.target.value}; their sessions ended.`)}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className={u.status === 'active' ? styles.active : styles.disabled}>{u.status}</td>
                  <td className="mono">{when(u.last_login_at)}</td>
                  <td className={styles.actions}>
                    {u.status === 'active' ? (
                      <button type="button" className={styles.button} disabled={busy || self} onClick={() => act({ id: u.id, action: 'disable' }, `${u.email} is disabled and signed out.`)}>
                        disable
                      </button>
                    ) : (
                      <button type="button" className={styles.button} disabled={busy} onClick={() => act({ id: u.id, action: 'enable' }, `${u.email} is enabled.`)}>
                        enable
                      </button>
                    )}
                    <button type="button" className={styles.button} disabled={busy} onClick={() => act({ id: u.id, action: 'logout_all' }, `${u.email} is signed out everywhere.`)}>
                      sign out everywhere
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <section className={styles.add} aria-labelledby="add-title">
        <p className="marker-muted">02 / Add a user</p>
        <h2 id="add-title" className={styles.h2}>
          They get a one-time password and must choose their own at first sign-in.
        </h2>
        <form className={styles.form} onSubmit={add}>
          <label className={styles.label} htmlFor="new-email">
            email
          </label>
          <input className={styles.input} id="new-email" name="email" type="email" required autoComplete="off" />
          <label className={styles.label} htmlFor="new-role">
            role
          </label>
          <select className={styles.select} id="new-role" name="role" defaultValue="viewer">
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <button className={styles.primary} type="submit" disabled={busy}>
            Add user
          </button>
        </form>
        {created ? (
          <div className={styles.otp} role="status">
            <p>
              One-time password for <strong>{created.email}</strong>. It is shown once: copy it now and give it to them in person.
            </p>
            <code className={styles.otpValue} data-testid="one-time-password">
              {created.password}
            </code>
          </div>
        ) : null}
      </section>
    </>
  );
}
