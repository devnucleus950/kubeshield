// Correlation: which detections belong to the same incident. Pure: no clock (the
// caller passes `nowMs`), no ids (the caller's store assigns them), no I/O.
//
// Rules:
// 1. Only runtime detections are grouped; posture findings are context (skipped_posture).
//    Suppressed detections never join (skipped_suppressed).
// 2. Group by pod_uid. A detection without one waits (enrichment `missing`, up to
//    CORRELATOR_WAIT_ENRICH_SECONDS for Phase 2's backfill) or is skipped_unenriched.
// 3. Sort by (event time, detection id), never by arrival.
// 4. A new session starts when the gap to the previous detection is GREATER than
//    the quiet period. Exactly equal stays joined. All in integer milliseconds.
// 5. A session becomes an incident only with an anchor: a score >= the open minimum.
//    Otherwise each of its detections is skipped_low.
// 6. Every detection in an anchored session is linked, low ones included.
// 7. At most `maxDetections` are linked, in sort order; the rest are skipped_cap.
import { compareDetections, type CorrDetection, type EnrichmentStatus } from './types.js';

export interface GroupConfig {
  quietMs: number;
  minOpenScore: number;
  maxDetections: number;
  waitEnrichMs: number;
  linkBackMs: number;
}

export type Outcome =
  | 'linked'
  | 'skipped_low'
  | 'skipped_posture'
  | 'skipped_unenriched'
  | 'skipped_cap'
  | 'skipped_error'
  | 'skipped_suppressed';

/** What to do with one detection before grouping. */
export type Classification = { kind: 'group' } | { kind: 'wait' } | { kind: 'skip'; outcome: Outcome };

/**
 * `ageMs`: how long the detection has been waiting (now minus its created_at).
 * `enrichment`: the event's enrichment_status.
 */
export function classify(d: CorrDetection, enrichment: EnrichmentStatus, ageMs: number, config: Pick<GroupConfig, 'waitEnrichMs'>): Classification {
  if (d.kind === 'posture') return { kind: 'skip', outcome: 'skipped_posture' };
  if (d.suppressed) return { kind: 'skip', outcome: 'skipped_suppressed' };
  if (d.podUid === null) {
    if (enrichment === 'missing' && ageMs < config.waitEnrichMs) return { kind: 'wait' };
    return { kind: 'skip', outcome: 'skipped_unenriched' };
  }
  return { kind: 'group' };
}

export interface Session {
  /** Every detection of the session, deduplicated, in (event time, id) order. */
  detections: CorrDetection[];
  anchored: boolean;
  /** Anchored only: the first `maxDetections`. */
  linked: CorrDetection[];
  /** Anchored only: the rest. */
  capped: CorrDetection[];
  firstMs: number;
  lastMs: number;
}

/** Only groupable detections count: runtime, not suppressed, with a pod. */
export function isGroupable(d: CorrDetection): boolean {
  return d.kind === 'runtime' && !d.suppressed && d.podUid !== null;
}

/** Cuts one pod's detections into sessions. Depends only on the SET of detections. */
export function groupPod(detections: readonly CorrDetection[], config: Pick<GroupConfig, 'quietMs' | 'minOpenScore' | 'maxDetections'>): Session[] {
  const unique = new Map<string, CorrDetection>();
  for (const d of detections) if (isGroupable(d)) unique.set(d.detectionId, d);
  const sorted = [...unique.values()].sort(compareDetections);

  const sessions: Session[] = [];
  let current: CorrDetection[] = [];
  const close = () => {
    if (current.length === 0) return;
    const anchored = current.some((d) => d.score >= config.minOpenScore);
    sessions.push({
      detections: current,
      anchored,
      linked: anchored ? current.slice(0, config.maxDetections) : [],
      capped: anchored ? current.slice(config.maxDetections) : [],
      firstMs: current[0]!.eventTimeMs,
      lastMs: current.at(-1)!.eventTimeMs,
    });
    current = [];
  };
  for (const d of sorted) {
    const prev = current.at(-1);
    if (prev && d.eventTimeMs - prev.eventTimeMs > config.quietMs) close();
    current.push(d);
  }
  close();
  return sessions;
}

/** An incident as the store has it, for matching. */
export interface StoredIncident {
  id: string;
  firstDetectionId: string;
  firstMs: number;
  lastMs: number;
  createdAtMs: number;
  status: 'open' | 'closed';
  /** Its currently linked detection ids. */
  detectionIds: readonly string[];
}

export type IncidentRef = { existing: string } | { new: number };

export interface PlannedIncident {
  ref: IncidentRef;
  session: Session;
  /** Stored incidents this session bridged into `ref`: they get merged_into and are closed. */
  mergedIds: string[];
  /** The incident this one follows (link back), if any. */
  previous: IncidentRef | null;
  status: 'open' | 'closed';
  /** True when a closed incident was extended by a late detection and is open again. */
  reopened: boolean;
  /** True when the link set differs from what was stored (always true for a new incident). */
  linksChanged: boolean;
}

export interface PodPlan {
  incidents: PlannedIncident[];
  /** One outcome per detection in the window's sessions. */
  outcomes: Map<string, { outcome: Outcome; incident: IncidentRef | null }>;
  /** Stored incidents in the window whose first detection is in no session (their evidence was deleted). */
  orphaned: string[];
}

export function statusAt(lastMs: number, nowMs: number, quietMs: number): 'open' | 'closed' {
  return nowMs - lastMs > quietMs ? 'closed' : 'open';
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;

/**
 * Decides one pod's incidents.
 * - `window`: every groupable detection of the pod from a session boundary onward (the
 *   store walks back until it finds a silence longer than the quiet period).
 * - `stored`: the pod's non-merged incidents whose detections fall in that window.
 * - `prior`: the pod's incidents that ended before the window (candidates for link back).
 */
export function decidePod(input: {
  window: readonly CorrDetection[];
  stored: readonly StoredIncident[];
  prior: readonly Pick<StoredIncident, 'id' | 'firstMs' | 'lastMs'>[];
  config: GroupConfig;
  nowMs: number;
}): PodPlan {
  const { config, nowMs } = input;
  const sessions = groupPod(input.window, config);
  const sessionOf = new Map<string, number>();
  sessions.forEach((s, i) => s.detections.forEach((d) => sessionOf.set(d.detectionId, i)));

  // An incident belongs to the session that contains its earliest linked detection.
  const matches = new Map<number, StoredIncident[]>();
  const orphaned: string[] = [];
  for (const inc of input.stored) {
    // Its earliest linked detection that still exists (Phase 2 replay can delete detections).
    let i = sessionOf.get(inc.firstDetectionId);
    if (i === undefined) {
      const present = inc.detectionIds.map((id) => sessionOf.get(id)).filter((x): x is number => x !== undefined);
      if (present.length > 0) i = Math.min(...present);
    }
    if (i === undefined || !sessions[i]!.anchored) {
      orphaned.push(inc.id);
      continue;
    }
    matches.set(i, [...(matches.get(i) ?? []), inc]);
  }

  const incidents: PlannedIncident[] = [];
  const outcomes: PodPlan['outcomes'] = new Map();
  let created = 0;
  // Link back candidates, kept in time order: earlier incidents, then this window's sessions.
  const timeline: { ref: IncidentRef; firstMs: number; lastMs: number }[] = input.prior
    .map((p) => ({ ref: { existing: p.id } as IncidentRef, firstMs: p.firstMs, lastMs: p.lastMs }))
    .sort((a, b) => a.lastMs - b.lastMs);

  sessions.forEach((session, i) => {
    if (!session.anchored) {
      for (const d of session.detections) outcomes.set(d.detectionId, { outcome: 'skipped_low', incident: null });
      return;
    }
    // Oldest survives: earliest first event time, then earliest creation, then id.
    const found = [...(matches.get(i) ?? [])].sort(
      (a, b) => a.firstMs - b.firstMs || a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const survivor = found[0];
    const ref: IncidentRef = survivor ? { existing: survivor.id } : { new: created++ };

    // Link back: the most recent earlier incident that ended within the window before this began.
    let previous: IncidentRef | null = null;
    for (let k = timeline.length - 1; k >= 0; k--) {
      const t = timeline[k]!;
      if (t.lastMs < session.firstMs) {
        if (session.firstMs - t.lastMs <= config.linkBackMs) previous = t.ref;
        break;
      }
    }
    timeline.push({ ref, firstMs: session.firstMs, lastMs: session.lastMs });

    const linkedIds = session.linked.map((d) => d.detectionId);
    const linksChanged = !survivor || found.length > 1 || !sameSet(survivor.detectionIds, linkedIds);
    const status = statusAt(session.lastMs, nowMs, config.quietMs);
    const reopened = survivor !== undefined && survivor.status === 'closed' && status === 'open' && linksChanged;

    incidents.push({ ref, session, mergedIds: found.slice(1).map((f) => f.id), previous, status, reopened, linksChanged });
    for (const d of session.linked) outcomes.set(d.detectionId, { outcome: 'linked', incident: ref });
    for (const d of session.capped) outcomes.set(d.detectionId, { outcome: 'skipped_cap', incident: null });
  });

  return { incidents, outcomes, orphaned };
}
