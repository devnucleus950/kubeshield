// Final score = base score + every modifier that applied, kept within 0 to 100
// (section 9.4). The breakdown always adds up to the final score, including a
// line for the cap, so "why is this a 90?" always has an answer.
import { severityFor, type ScoreContribution, type Severity } from '@kubeshield/shared';

export interface Score {
  base: number;
  final: number;
  severity: Severity;
  breakdown: ScoreContribution[];
}

export function computeScore(base: number, modifiers: readonly ScoreContribution[]): Score {
  const breakdown: ScoreContribution[] = [{ label: 'base score', delta: base }, ...modifiers];
  const total = breakdown.reduce((sum, c) => sum + c.delta, 0);
  if (total > 100) breakdown.push({ label: 'capped at 100', delta: 100 - total });
  if (total < 0) breakdown.push({ label: 'raised to 0', delta: -total });
  const final = Math.min(100, Math.max(0, total));
  return { base, final, severity: severityFor(final), breakdown };
}
