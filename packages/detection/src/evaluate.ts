// Event (plus its enrichment) in, detections out. Pure: no clock, database or
// network of its own; the caller passes the time and the protected namespaces.
import type { Category, ScoreContribution, Severity, Stage } from '@kubeshield/shared';
import { fillReason } from './explain.js';
import { makeGetter, type EventInput } from './fields.js';
import type { RuleSet } from './load.js';
import { computeScore } from './score.js';
import { findSuppression } from './suppress.js';

/** A detection before the worker gives it an id, event id and created_at. */
export interface DetectionDraft {
  rule_id: string;
  rule_version: number;
  category: Category;
  stage: Stage;
  technique: string | null;
  score_base: number;
  score_final: number;
  severity: Severity;
  score_breakdown: ScoreContribution[];
  reason: string;
  suppressed: boolean;
  suppression_id: string | null;
}

export interface EvaluateOptions {
  /** Suppression expiry is checked against this time. */
  now: Date;
  protectedNamespaces: ReadonlySet<string>;
}

/** Thrown when one rule fails on one event. The caller stores the event anyway. */
export class RuleEvaluationError extends Error {
  constructor(
    readonly ruleId: string,
    cause: unknown,
  ) {
    super(`rule ${ruleId} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'RuleEvaluationError';
  }
}

export function evaluate(ruleSet: RuleSet, event: EventInput, options: EvaluateOptions): DetectionDraft[] {
  const get = makeGetter(event, options.protectedNamespaces);
  const origin = event.origin ?? 'runtime'; // messages from before Phase 2 have no origin
  const target = {
    namespace: event.namespace ?? null,
    workload_name: event.workload_name ?? null,
    image: event.image ?? null,
  };
  const detections: DetectionDraft[] = [];

  for (const rule of ruleSet.rules) {
    if (rule.appliesTo !== 'any' && rule.appliesTo !== origin) continue;
    try {
      if (!rule.match(get)) continue;
      const applied = rule.modifiers.filter((m) => m.match(get)).map((m) => ({ label: m.label, delta: m.add }));
      const score = computeScore(rule.baseScore, applied);
      const suppression = findSuppression(ruleSet.suppressions, rule.id, target, options.now);
      detections.push({
        rule_id: rule.id,
        rule_version: rule.version,
        category: rule.category,
        stage: rule.stage,
        technique: rule.technique,
        score_base: score.base,
        score_final: score.final,
        severity: score.severity,
        score_breakdown: score.breakdown,
        reason: fillReason(rule.reason, get),
        suppressed: suppression !== null,
        suppression_id: suppression?.id ?? null,
      });
    } catch (err) {
      throw new RuleEvaluationError(rule.id, err);
    }
  }
  return detections;
}
