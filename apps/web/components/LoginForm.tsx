'use client';
// The sign-in form. Posts JSON to /api/session (same origin). Shows only the messages
// the server sends: the one generic failure, or "Too many attempts ...".
import { useState, type FormEvent } from 'react';
import styles from './AuthPanel.module.css';

export function LoginForm({ next }: { next: string }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: String(form.get('email') ?? ''), password: String(form.get('password') ?? '') }),
      });
      const body = (await res.json().catch(() => ({}))) as { next?: string | null; error?: { message?: string } };
      if (res.ok) {
        window.location.assign(body.next ?? next);
        return;
      }
      setError(body.error?.message ?? 'Email or password is wrong');
    } catch {
      setError('Could not reach the server. Try again.');
    }
    setBusy(false);
  }

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      <label className={styles.label} htmlFor="email">
        email
      </label>
      <input className={styles.input} id="email" name="email" type="email" autoComplete="username" required autoFocus />
      <label className={styles.label} htmlFor="password">
        password
      </label>
      <input className={styles.input} id="password" name="password" type="password" autoComplete="current-password" required />
      <p className={styles.error} role="alert" aria-live="assertive">
        {error}
      </p>
      <button className={styles.primary} type="submit" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
