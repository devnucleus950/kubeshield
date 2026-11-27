import { describe, expect, it } from 'vitest';
import { computeScore } from './score.js';

const sum = (s: ReturnType<typeof computeScore>) => s.breakdown.reduce((t, c) => t + c.delta, 0);

describe('computeScore', () => {
  it('adds modifiers to the base and lists every contribution', () => {
    const s = computeScore(70, [
      { label: 'protected namespace', delta: 10 },
      { label: 'privileged workload', delta: 10 },
    ]);
    expect(s.final).toBe(90);
    expect(s.severity).toBe('critical');
    expect(s.breakdown).toEqual([
      { label: 'base score', delta: 70 },
      { label: 'protected namespace', delta: 10 },
      { label: 'privileged workload', delta: 10 },
    ]);
    expect(sum(s)).toBe(s.final);
  });

  it('caps at 100 and the breakdown still adds up', () => {
    const s = computeScore(85, [{ label: 'a', delta: 10 }, { label: 'b', delta: 10 }]);
    expect(s.final).toBe(100);
    expect(s.breakdown.at(-1)).toEqual({ label: 'capped at 100', delta: -5 });
    expect(sum(s)).toBe(100);
  });

  it('never goes below 0', () => {
    const s = computeScore(10, [{ label: 'known safe', delta: -30 }]);
    expect(s.final).toBe(0);
    expect(sum(s)).toBe(0);
  });

  it.each([
    [24, 'low'],
    [25, 'medium'],
    [49, 'medium'],
    [50, 'high'],
    [74, 'high'],
    [75, 'critical'],
  ] as const)('a final score of %i is %s', (final, severity) => {
    expect(computeScore(final, []).severity).toBe(severity);
  });
});
