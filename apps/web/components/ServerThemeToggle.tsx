// Server wrapper: reads the theme cookie so the toggle's label is right on first paint.
import { cookies } from 'next/headers';
import { parseTheme, THEME_COOKIE } from '../lib/theme';
import { ThemeToggle } from './ThemeToggle';

export async function ServerThemeToggle() {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return <ThemeToggle initial={theme} />;
}
