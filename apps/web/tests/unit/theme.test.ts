import { describe, expect, it } from 'vitest';
import { otherTheme, parseTheme } from '../../lib/theme';

describe('theme cookie parsing', () => {
  it('accepts exactly dark and light', () => {
    expect(parseTheme('dark')).toBe('dark');
    expect(parseTheme('light')).toBe('light');
  });

  it('anything else means "no choice yet"', () => {
    for (const v of [undefined, null, '', 'Dark', 'LIGHT', ' dark', 'dark;', 'blue', 1, {}]) expect(parseTheme(v)).toBeNull();
  });

  it('otherTheme flips', () => {
    expect(otherTheme('dark')).toBe('light');
    expect(otherTheme('light')).toBe('dark');
  });
});
