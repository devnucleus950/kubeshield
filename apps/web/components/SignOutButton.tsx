'use client';
// Signs this browser out (DELETE /api/session) and goes to the sign-in page.
import { useState } from 'react';
import styles from './SignOutButton.module.css';

export function SignOutButton() {
  const [busy, setBusy] = useState(false);
  async function signOut() {
    setBusy(true);
    await fetch('/api/session', { method: 'DELETE' }).catch(() => undefined);
    window.location.assign('/login');
  }
  return (
    <button type="button" className={styles.button} onClick={signOut} disabled={busy} data-testid="sign-out">
      sign out
    </button>
  );
}
