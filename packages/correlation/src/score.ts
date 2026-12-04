// Incident risk score: a number from 0 to 100 and the lines it is made of.
// Pure: the config is passed in; parsing the YAML is separate (parseScoring).
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { compareDetections, type CorrDetection } from './types.js';

/** Bumped when grouping, scoring or explanation code changes meaning. Stored with the scoring version. */
export const LOGIC_CODE_VERSION = 'p3.1';

const count = z.number().int().min(0);

export const scoringSchema = z
  .strictObject({
    version: z.number().int().positive(),
    bands: z
      .strictObject({ low: count, medium: count, high: count, critical: count })
      .refine((b) => b.low === 0, { message: 'low must start at 0' })
      .refine((b) => b.low < b.medium && b.medium < b.high && b.high < b.critical && b.critical <= 100, {
        message: 'bands must be ascending (low < medium < high < critical <= 100)',
      }),
    stage_order: z
      .array(z.string().regex(/^[a-z_]+$/))
      .min(1)
      .refine((s) => new Set(s).size === s.length, { message: 'stage_order has a duplicate' }),
    factors: z.strictObject({
      stage_spread: z.strictObject({ points_per_extra_stage: count, max: count }),
      progression: z.strictObject({ min_forward_moves: count, points: count }),
      repeat: z.strictObject({ points_per_extra: count, max: count }),
      posture: z.strictObject({ points_per_check: count, max: count, lookback_seconds: count }),
    }),
  });

export type ScoringConfig = z.infer<typeof scoringSchema>;

export type ParseResult = { ok: true; config: ScoringConfig } | { ok: false; error: string };

/** Never throws: a bad file gives { ok: false, error } naming the problem. */
export function parseScoring(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(text, { maxAliasCount: 50 });
  } catch (err) {
    return { ok: false, error: `not valid YAML: ${(err as Error).message.split('\n')[0]}` };
  }
  const result = scoringSchema.safeParse(raw);
  if (result.success) return { ok: true, config: result.data };
  const issue = result.error.issues[0]!;
  return { ok: false, error: `${issue.path.join('.') || '(file)'}: ${issue.message}` };
}

export function logicVersion(config: ScoringConfig): string {
  return `${LOGIC_CODE_VERSION}+scoring.v${config.version}`;
}

export type Band = 'low' | 'medium' | 'high' | 'critical';

export function bandFor(score: number, bands: ScoringConfig['bands']): Band {
  if (score >= bands.critical) return 'critical';
  if (score >= bands.high) return 'high';
  if (score >= bands.medium) return 'medium';
  return 'low';
}

export type FactorKey = 'base' | 'stage_spread' | 'progression' | 'repeat' | 'posture' | 'clamp';

export interface RiskFactor {
  key: FactorKey;
  label: string;
  points: number;
  detail: Record<string, unknown>;
}

export interface RiskResult {
  score: number;
  band: Band;
  /** Display order. Every line before `clamp` adds up to the raw total; all lines add up to `score`. */
  factors: RiskFactor[];
}

export type ScoredDetection = Pick<CorrDetection, 'detectionId' | 'eventTimeMs' | 'ruleId' | 'stage' | 'score'>;

export interface ScoreInput {
  /** The incident's linked detections. */
  detections: readonly ScoredDetection[];
  /** Distinct rule ids of the active posture findings on the pod (see activePosture). */
  postureRuleIds: readonly string[];
}

/** Stages in stage_order; any stage the order does not know goes last, alphabetically. */
export function orderStages(stages: Iterable<string>, order: readonly string[]): string[] {
  const rank = (s: string) => {
    const i = order.indexOf(s);
    return i === -1 ? order.length : i;
  };
  return [...new Set(stages)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Stages by first appearance in (event time, id) order. */
export function stagesByFirstAppearance(detections: readonly ScoredDetection[]): string[] {
  const seen: string[] = [];
  for (const d of [...detections].sort(compareDetections)) if (!seen.includes(d.stage)) seen.push(d.stage);
  return seen;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function scoreIncident(input: ScoreInput, config: ScoringConfig): RiskResult {
  if (input.detections.length === 0) throw new Error('scoreIncident needs at least one detection');
  const f = config.factors;
  const factors: RiskFactor[] = [];

  // base: the worst single detection (ties: lowest rule id, so the line is stable)
  const top = [...input.detections].sort((a, b) => b.score - a.score || (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0))[0]!;
  factors.push({ key: 'base', label: `Highest detection: ${top.ruleId} scored ${top.score}`, points: top.score, detail: { rule_id: top.ruleId, score: top.score } });

  // stage_spread
  const sequence = stagesByFirstAppearance(input.detections);
  const extraStages = sequence.length - 1;
  const spread = Math.min(f.stage_spread.max, extraStages * f.stage_spread.points_per_extra_stage);
  if (spread > 0) {
    factors.push({
      key: 'stage_spread',
      label: `Detections span ${plural(sequence.length, 'attack stage')} (${extraStages} beyond the first)`,
      points: spread,
      detail: { stages: orderStages(sequence, config.stage_order), extra_stages: extraStages, per_stage: f.stage_spread.points_per_extra_stage, max: f.stage_spread.max },
    });
  }

  // progression: consecutive first appearances that move forward in stage_order
  const known = sequence.filter((s) => config.stage_order.includes(s));
  let forward = 0;
  for (let i = 1; i < known.length; i++) if (config.stage_order.indexOf(known[i]!) > config.stage_order.indexOf(known[i - 1]!)) forward++;
  if (f.progression.points > 0 && forward >= f.progression.min_forward_moves && f.progression.min_forward_moves > 0) {
    factors.push({
      key: 'progression',
      label: `Stages move forward through the attack order (${plural(forward, 'forward move')})`,
      points: f.progression.points,
      detail: { sequence, forward_moves: forward, min_forward_moves: f.progression.min_forward_moves },
    });
  }

  // repeat: extra occurrences of the same rule
  const perRule = new Map<string, number>();
  for (const d of input.detections) perRule.set(d.ruleId, (perRule.get(d.ruleId) ?? 0) + 1);
  const extras = [...perRule].filter(([, n]) => n > 1).sort(([a], [b]) => (a < b ? -1 : 1));
  const extraCount = extras.reduce((s, [, n]) => s + n - 1, 0);
  const repeat = Math.min(f.repeat.max, extraCount * f.repeat.points_per_extra);
  if (repeat > 0) {
    factors.push({
      key: 'repeat',
      label: `Rules fired more than once (${plural(extraCount, 'extra occurrence')})`,
      points: repeat,
      detail: { extra_by_rule: Object.fromEntries(extras.map(([r, n]) => [r, n - 1])), per_extra: f.repeat.points_per_extra, max: f.repeat.max },
    });
  }

  // posture: distinct configuration findings on the pod
  const checks = [...new Set(input.postureRuleIds)].sort();
  const posture = Math.min(f.posture.max, checks.length * f.posture.points_per_check);
  if (posture > 0) {
    factors.push({
      key: 'posture',
      label: `Pod has ${plural(checks.length, 'configuration finding')} (${checks.join(', ')})`,
      points: posture,
      detail: { checks, per_check: f.posture.points_per_check, max: f.posture.max },
    });
  }

  const raw = factors.reduce((s, x) => s + x.points, 0);
  if (raw > 100) {
    factors.push({ key: 'clamp', label: `Capped at 100 (raw total ${raw})`, points: 100 - raw, detail: { raw_total: raw } });
  }
  const score = Math.min(100, raw);
  return { score, band: bandFor(score, config.bands), factors };
}

/**
 * The posture findings that count for an incident: posture detections on the same pod whose
 * event time is not after the incident's last event, and (unless lookback is 0) within
 * lookback_seconds before it. Event times only, so a rebuild next week gives today's answer.
 */
export function activePosture(
  posture: readonly Pick<CorrDetection, 'ruleId' | 'eventTimeMs' | 'suppressed'>[],
  incidentLastMs: number,
  lookbackSeconds: number,
): string[] {
  const ids = posture
    .filter((p) => !p.suppressed && p.eventTimeMs <= incidentLastMs && (lookbackSeconds === 0 || incidentLastMs - p.eventTimeMs <= lookbackSeconds * 1000))
    .map((p) => p.ruleId);
  return [...new Set(ids)].sort();
}
