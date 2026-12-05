'use client';
// The sun/moon button. Square 40x40; sun while dark, moon while light (shown by CSS from
// <html data-theme>, so the right icon is there on first paint). Clicking switches
// data-theme at once and saves the choice through POST /api/theme.
import { useEffect, useState } from 'react';
import { otherTheme, type Theme } from '../lib/theme';
import styles from './ThemeToggle.module.css';

function currentTheme(): Theme {
  const set = document.documentElement.dataset.theme;
  if (set === 'dark' || set === 'light') return set;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function ThemeToggle({ initial }: { initial: Theme | null }) {
  const [theme, setTheme] = useState<Theme>(initial ?? 'dark');

  // With no cookie the server could not know the system preference: read it now.
  useEffect(() => {
    setTheme(currentTheme());
  }, []);

  function toggle() {
    const next = otherTheme(currentTheme());
    document.documentElement.dataset.theme = next;
    setTheme(next);
    void fetch('/api/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: next }),
    }).catch(() => undefined); // the switch already happened; only remembering it failed
  }

  return (
    <button type="button" className={styles.toggle} onClick={toggle} aria-label={`Switch to ${otherTheme(theme)} theme`} data-testid="theme-toggle">
      <svg className={styles.sun} viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </svg>
      <svg className={styles.moon} viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
        <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
      </svg>
    </button>
  );
}
