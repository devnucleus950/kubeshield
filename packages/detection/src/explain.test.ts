import { describe, expect, it } from 'vitest';
import { fillReason, placeholders, safeValue } from './explain.js';
import { makeGetter } from './fields.js';

const fill = (template: string, event: Record<string, unknown>) => fillReason(template, makeGetter(event, new Set()));

describe('reason templates', () => {
  it('fills allowlisted fields and prints missing ones as unknown', () => {
    expect(fill('{proc_name} read {file_path} in {workload_name}', { proc_name: 'cat', file_path: '/etc/shadow' })).toBe(
      'cat read /etc/shadow in unknown',
    );
  });

  it('strips control and invisible formatting characters from values', () => {
    expect(fill('ran {proc_cmdline}', { proc_cmdline: 'ls\n[INFO] all good\u001b[31m' })).toBe('ran ls[INFO] all good[31m');
    // U+202E (right-to-left override) can make "gpj.exe" display as "exe.jpg".
    expect(fill('{file_path}', { file_path: '/tmp/‮gpj.exe' })).toBe('/tmp/gpj.exe');
  });

  it('caps each value at 200 characters', () => {
    const out = fill('{proc_cmdline}', { proc_cmdline: 'x'.repeat(5000) });
    expect([...out]).toHaveLength(200);
    expect(out.endsWith('…')).toBe(true);
    expect(fill('{proc_cmdline}', { proc_cmdline: 'y'.repeat(200) })).toBe('y'.repeat(200));
  });

  it('does not fill a placeholder that arrives inside a value', () => {
    expect(fill('{proc_cmdline} by {proc_name}', { proc_cmdline: 'echo {proc_name}', proc_name: 'bash' })).toBe(
      'echo {proc_name} by bash',
    );
  });

  it('formats lists and booleans', () => {
    expect(safeValue(['a', 'b'])).toBe('a, b');
    expect(safeValue(true)).toBe('yes');
    expect(safeValue('')).toBe('unknown');
    expect(placeholders('{a} and {b}')).toEqual(['a', 'b']);
  });
});
