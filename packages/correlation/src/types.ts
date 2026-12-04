// The shapes the correlation logic works on. Plain data only: the correlator's
// store builds these from database rows, the fixture generator from simulated
// events, and the pure functions never see anything else.
import type { ProcessFields } from './process.js';

/** Runtime detections can form incidents; posture (configuration) findings only add context. */
export type DetectionKind = 'runtime' | 'posture';

export type EnrichmentStatus = 'enriched' | 'missing' | 'not_applicable';

/** One detection, with the time and pod of the event behind it. */
export interface CorrDetection {
  /** detections.detection_id (a uuid, compared as a lowercase string). */
  detectionId: string;
  ruleId: string;
  stage: string;
  /** detections.score_final */
  score: number;
  kind: DetectionKind;
  suppressed: boolean;
  /** detections.reason: already filled and cleaned by Phase 2, sanitised again before use. */
  reason: string;
  eventId: string;
  /** events.occurred_at in integer milliseconds since the epoch. */
  eventTimeMs: number;
  podUid: string | null;
}

/** One event's identity and process, the input to the process tree. */
export interface EventContext {
  eventId: string;
  eventTimeMs: number;
  containerId: string | null;
  process: ProcessFields;
  /** Optional ancestors above the parent, nearest first: [parent, grandparent, ...]. Not read from events (see process.ts). */
  ancestors?: { pid: number; name: string | null }[];
}

/** The pod identity copied onto an incident when it is created. */
export interface PodIdentity {
  podUid: string;
  namespace: string | null;
  podName: string | null;
  workloadKind: string | null;
  workloadName: string | null;
}

/**
 * Orders detections by (event time, detection id). The ONE comparator used for
 * every sort in the live path, the rebuild path and the tests. Detection ids are
 * lowercase uuid strings, so a plain string comparison matches Postgres's uuid order.
 */
export function compareDetections(a: Pick<CorrDetection, 'eventTimeMs' | 'detectionId'>, b: Pick<CorrDetection, 'eventTimeMs' | 'detectionId'>): number {
  if (a.eventTimeMs !== b.eventTimeMs) return a.eventTimeMs - b.eventTimeMs;
  return a.detectionId < b.detectionId ? -1 : a.detectionId > b.detectionId ? 1 : 0;
}

/** The same order for events: (event time, event id). */
export function compareEvents(a: Pick<EventContext, 'eventTimeMs' | 'eventId'>, b: Pick<EventContext, 'eventTimeMs' | 'eventId'>): number {
  if (a.eventTimeMs !== b.eventTimeMs) return a.eventTimeMs - b.eventTimeMs;
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
}

/** posture = the KS-CFG-* rules, which are exactly the rules with category config_violation. */
export function kindOfCategory(category: string): DetectionKind {
  return category === 'config_violation' ? 'posture' : 'runtime';
}
