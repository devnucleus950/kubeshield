import { describe, expect, it } from 'vitest';
import { severityFor } from './detection.js';

describe('severityFor', () => {
  it.each([
    [0, 'low'], [24, 'low'],
    [25, 'medium'], [49, 'medium'],
    [50, 'high'], [74, 'high'],
    [75, 'critical'], [100, 'critical'],
  ] as const)('score %i is %s', (score, band) => {
    expect(severityFor(score)).toBe(band);
  });

  it('rejects scores outside 0 to 100 and non-integers', () => {
    for (const bad of [-1, 101, 50.5, Number.NaN]) expect(() => severityFor(bad)).toThrow(RangeError);
  });
});
