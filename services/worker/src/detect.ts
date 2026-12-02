// Runs the rule engine on one event and turns its results into detection rows.
// Engine errors never block storage (section 12): the event is stored without
// detections, detected_at stays null, and the backfill job retries it later.
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { evaluate, RuleEvaluationError, type DetectionDraft, type RuleSet } from '@kubeshield/detection';
import type { NormalizedEvent } from '@kubeshield/shared';
import type { Enrichment } from './enrich.js';

export interface RuleSource {
  /** The current compiled rules, or null when none have loaded successfully yet. */
  current(): RuleSet | null;
}

export interface DetectionCtx {
  rules: RuleSource;
  protectedNamespaces: ReadonlySet<string>;
}

export interface DetectionRow extends DetectionDraft {
  detection_id: string;
  event_id: string;
}

export interface DetectOutcome {
  /** Null when the engine did not run (no rules) or failed; the backfill job will retry. */
  detectedAt: string | null;
  detections: DetectionRow[];
}

const NOT_RUN: DetectOutcome = { detectedAt: null, detections: [] };

/** `ruleSet` is a snapshot taken at the start of the batch, so a reload never lands mid-batch. */
export function detect(
  ruleSet: RuleSet | null,
  event: NormalizedEvent,
  enrichment: Enrichment,
  protectedNamespaces: ReadonlySet<string>,
  logger: Logger,
  now = new Date(),
): DetectOutcome {
  if (!ruleSet) return NOT_RUN;
  try {
    const drafts = evaluate(ruleSet, { ...event, ...enrichment }, { now, protectedNamespaces });
    return {
      detectedAt: now.toISOString(),
      detections: drafts.map((d) => ({ ...d, detection_id: randomUUID(), event_id: event.event_id })),
    };
  } catch (err) {
    logger.error(
      {
        event_id: event.event_id,
        rule_id: err instanceof RuleEvaluationError ? err.ruleId : undefined,
        err: (err as Error).message,
      },
      'rule engine failed on an event; stored without detections, backfill will retry',
    );
    return NOT_RUN;
  }
}
