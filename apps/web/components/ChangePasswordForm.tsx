'use client';
// Change your own password (POST /api/password). After a one-time password this is
// the only page a user can open until it is done.
import { useState, type FormEvent } from 'react';
import styles from './AuthPanel.module.css';

export function ChangePasswordForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const next = String(form.get('next') ?? '');
    if (next !== String(form.get('again') ?? '')) {
      setError('The two new passwords differ');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current: String(form.get('current') ?? ''), next }),
      });
      if (res.ok) {
        window.location.assign('/app/incidents');
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      setError(body.error?.message ?? 'Could not change the password');
    } catch {
      setError('Could not reach the server. Try again.');
    }
    setBusy(false);
  }

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      <label className={styles.label} htmlFor="current">
        current password
      </label>
      <input className={styles.input} id="current" name="current" type="password" autoComplete="current-password" required autoFocus />
      <label className={styles.label} htmlFor="next">
        new password (12 to 128 characters)
      </label>
      <input className={styles.input} id="next" name="next" type="password" autoComplete="new-password" required minLength={12} maxLength={128} />
      <label className={styles.label} htmlFor="again">
        new password again
      </label>
      <input className={styles.input} id="again" name="again" type="password" autoComplete="new-password" required />
      <p className={styles.error} role="alert" aria-live="assertive">
        {error}
      </p>
      <button className={styles.primary} type="submit" disabled={busy}>
        {busy ? 'Saving…' : 'Change password'}
      </button>
    </form>
  );
}
