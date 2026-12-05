// The theme cookie: `ks_theme` = "dark" or "light". Not secret. Anything else is
// treated as "no choice yet", and the page then follows the system preference.
export const THEME_COOKIE = 'ks_theme';
export const THEMES = ['dark', 'light'] as const;
export type Theme = (typeof THEMES)[number];

export function parseTheme(value: unknown): Theme | null {
  return value === 'dark' || value === 'light' ? value : null;
}

export function otherTheme(t: Theme): Theme {
  return t === 'dark' ? 'light' : 'dark';
}

/** One year: the choice is a preference, not a session. */
export const THEME_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
