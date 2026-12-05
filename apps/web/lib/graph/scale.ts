// "Timeline to scale" under the graph: a ruler from the incident's first second to its last,
// one tick per second (coarser for long incidents, so the ruler stays readable), square
// markers placed by event time, labels below. Positions are percentages for an SVG.
import type { StoryGroup } from '../story';
import { cut } from '../story';

export interface ScaleTick {
  pct: number;
  major: boolean;
  label: string | null;
}

export interface ScaleMark {
  pct: number;
  danger: boolean;
  label: string;
  time: string;
  /** 0 or 1: labels that would collide go on the second row. */
  row: number;
  anchor: 'start' | 'middle' | 'end';
}

export interface ScaleModel {
  seconds: number;
  stepSeconds: number;
  ticks: ScaleTick[];
  marks: ScaleMark[];
}

const STEPS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600];
const MAX_TICKS = 120;
const LABEL_EVERY = 5;
const COLLIDE_PCT = 14;

const secOf = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function tickLabel(epochSec: number, seconds: number): string {
  const iso = new Date(epochSec * 1000).toISOString();
  if (seconds < 60) return `:${iso.slice(17, 19)}`;
  if (seconds < 3600) return iso.slice(14, 19);
  return iso.slice(11, 16);
}

export function scaleModel(firstIso: string, lastIso: string, groups: readonly StoryGroup[]): ScaleModel {
  const start = secOf(firstIso);
  const seconds = Math.max(1, secOf(lastIso) - start);
  const step = STEPS.find((s) => seconds / s <= MAX_TICKS) ?? 3600;
  const ticks: ScaleTick[] = [];
  for (let k = 0, t = 0; t <= seconds; k++, t = k * step) {
    const major = k % LABEL_EVERY === 0 || t === seconds;
    ticks.push({ pct: (t / seconds) * 100, major, label: major ? tickLabel(start + t, seconds) : null });
  }
  // Always label the end of the ruler.
  if (ticks.at(-1)!.pct < 100) ticks.push({ pct: 100, major: true, label: tickLabel(start + seconds, seconds) });

  const lastPct = [-Infinity, -Infinity];
  const marks: ScaleMark[] = groups.map((g) => {
    const t = Math.floor(Date.parse(`${g.date}T${g.time}Z`) / 1000) - start;
    const pct = Math.min(100, Math.max(0, (t / seconds) * 100));
    const row = pct - lastPct[0]! >= COLLIDE_PCT ? 0 : pct - lastPct[1]! >= COLLIDE_PCT ? 1 : 0;
    lastPct[row] = pct;
    const what = g.commands[0] ?? g.names[0] ?? '';
    const repeats = g.rules.length === 1 && /×\d+$/.test(g.rules[0]!) ? ` ${g.rules[0]!.split(' ').at(-1)}` : '';
    return {
      pct,
      danger: g.danger,
      label: `${cut(what, 22)}${repeats}`,
      time: g.time,
      row,
      anchor: pct < 6 ? 'start' : pct > 94 ? 'end' : 'middle',
    };
  });
  return { seconds, stepSeconds: step, ticks, marks };
}
