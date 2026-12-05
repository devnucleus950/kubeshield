// The score ruler (section 9, "How N adds up"): one bar whose segments are the API's
// factor lines, each as wide as its points. The bar's scale is max(raw total, 100), so
// a raw total over 100 overflows the cap line (dashed, at 100) and the part beyond it is
// hatched. A total under 100 leaves the rest of the bar empty. Pure: tested on its own.
import type { RiskFactor } from './schemas';

export const CAP = 100;

export interface RulerSegment {
  key: RiskFactor['key'];
  points: number;
  /** Start and width as percentages of the bar. */
  start: number;
  width: number;
  /** Short mono words inside the segment ("BASE · KS-RT-004", "STAGES"); null when too narrow. */
  word: string | null;
  filled: boolean;
}

export interface RulerModel {
  segments: RulerSegment[];
  /** Sum of the adding lines (everything except the clamp). */
  raw: number;
  /** The score after the cap: raw plus the clamp line. */
  total: number;
  capped: boolean;
  /** Where the cap line sits (percent of the bar); null when the raw total is not over 100. */
  capAt: number | null;
  /** The lines in plain words, in the API's order (0-point lines are left out). */
  lines: { key: RiskFactor['key']; signed: string; label: string }[];
}

/** Below this width a segment shows only its number. */
const WORD_MIN_WIDTH = 12;

const WORDS: Record<RiskFactor['key'], string> = {
  base: 'BASE',
  stage_spread: 'STAGES',
  progression: 'FORWARD',
  repeat: 'REPEATS',
  posture: 'POSTURE',
  clamp: 'CAPPED',
};

const signed = (n: number) => (n >= 0 ? `+${n}` : String(n));
const round = (n: number) => Math.round(n * 1000) / 1000;

export function rulerModel(factors: readonly RiskFactor[]): RulerModel {
  const ordered = [...factors].sort((a, b) => a.position - b.position).filter((f) => f.points !== 0);
  const adding = ordered.filter((f) => f.key !== 'clamp' && f.points > 0);
  const raw = adding.reduce((s, f) => s + f.points, 0);
  const reductions = ordered.filter((f) => f.key === 'clamp' || f.points < 0).reduce((s, f) => s + f.points, 0);
  const scale = Math.max(raw, CAP);

  let at = 0;
  const segments: RulerSegment[] = adding.map((f) => {
    const width = (f.points / scale) * 100;
    const rule = f.key === 'base' && typeof f.detail.rule_id === 'string' ? f.detail.rule_id : null;
    const seg: RulerSegment = {
      key: f.key,
      points: f.points,
      start: round(at),
      width: round(width),
      word: width >= WORD_MIN_WIDTH ? (rule ? `${WORDS.base} · ${rule}` : WORDS[f.key]) : null,
      filled: f.key === 'base',
    };
    at += width;
    return seg;
  });

  return {
    segments,
    raw,
    total: raw + reductions,
    capped: raw > CAP,
    capAt: raw > CAP ? round((CAP / scale) * 100) : null,
    lines: ordered.map((f) => ({ key: f.key, signed: f.key === 'base' ? String(f.points) : signed(f.points), label: f.label })),
  };
}

/** "How 100 adds up · raw 120, capped at 100" */
export function rulerHeading(score: number, m: RulerModel): string {
  return m.capped ? `How ${score} adds up · raw ${m.raw}, capped at ${CAP}` : `How ${score} adds up`;
}

/** Text for screen readers: the whole bar in one sentence. */
export function rulerLabel(score: number, m: RulerModel): string {
  const parts = m.segments.map((s) => `${s.key === 'base' ? s.points : signed(s.points)} ${WORDS[s.key].toLowerCase()}`);
  return `Score ruler: ${parts.join(', ')}${m.capped ? `; raw ${m.raw}, capped at ${CAP}` : ''}; score ${score}.`;
}
