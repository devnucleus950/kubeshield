// Test helpers: load the committed fixtures and shuffle with a seeded generator.
// Used only by *.test.ts files; not exported from index.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { classify, decidePod, groupPod, isGroupable, statusAt, type GroupConfig, type IncidentRef, type Outcome, type StoredIncident } from './group.js';
import { materializeIncident, type IncidentFacts } from './incident.js';
import type { ProcessFields } from './process.js';
import { parseScoring } from './score.js';
import type { TreeInput } from './tree.js';
import { kindOfCategory, type CorrDetection, type EnrichmentStatus } from './types.js';

export interface FixtureFile {
  scenario: string;
  start: string;
  pods: { pod_uid: string; namespace: string; pod_name: string; workload_kind: string; workload_name: string; privileged: boolean; container_id: string }[];
  events: { event_id: string; event_time: string; part?: 'bursts' | 'late'; pod_uid: string; container_id: string; process: ProcessFields }[];
  detections: {
    detection_id: string; event_id: string; event_time: string; pod_uid: string; rule_id: string; rule_name: string;
    category: string; stage: string; score: number; suppressed: boolean; reason: string;
  }[];
}

const DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

export function loadFixture(name: string): FixtureFile {
  return JSON.parse(readFileSync(`${DIR}${name}.json`, 'utf8')) as FixtureFile;
}

export const SCENARIO_NAMES = ['kill-chain', 'benign-noise', 'two-pods', 'pid-reuse', 'late-bridge'] as const;

export function fixtureDetections(f: FixtureFile, part?: 'bursts' | 'late'): CorrDetection[] {
  const parts = new Map(f.events.map((e) => [e.event_id, e.part]));
  return f.detections
    .filter((d) => part === undefined || parts.get(d.event_id) === part)
    .map((d) => ({
      detectionId: d.detection_id,
      ruleId: d.rule_id,
      stage: d.stage,
      score: d.score,
      kind: kindOfCategory(d.category),
      suppressed: d.suppressed,
      reason: d.reason,
      eventId: d.event_id,
      eventTimeMs: Date.parse(d.event_time),
      podUid: d.pod_uid,
    }));
}

export const ENRICHED: EnrichmentStatus = 'enriched';

export function fixtureRuleNames(f: FixtureFile): Map<string, string> {
  return new Map(f.detections.map((d) => [d.rule_id, d.rule_name]));
}

/** Tree inputs for the events behind the given detections (all of them by default). */
export function fixtureTreeInputs(f: FixtureFile, podUid?: string): TreeInput[] {
  const byEvent = new Map<string, string[]>();
  for (const d of f.detections) {
    if (podUid !== undefined && d.pod_uid !== podUid) continue;
    byEvent.set(d.event_id, [...(byEvent.get(d.event_id) ?? []), d.detection_id]);
  }
  return f.events
    .filter((e) => byEvent.has(e.event_id))
    .map((e) => ({
      eventId: e.event_id,
      eventTimeMs: Date.parse(e.event_time),
      containerId: e.container_id,
      process: e.process,
      detectionIds: byEvent.get(e.event_id)!,
    }));
}

/** mulberry32: small, seeded, good enough to shuffle test input. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], seed: number): T[] {
  const rnd = seeded(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ---- An in-memory correlator that drives decidePod the way the database store does ----

export interface MemIncident extends StoredIncident {
  mergedInto: string | null;
  previousId: string | null;
  reopenCount: number;
  podUid: string;
}

export class MemoryCorrelator {
  readonly known = new Map<string, CorrDetection & { createdAtMs: number; enrichment: EnrichmentStatus }>();
  readonly outcomes = new Map<string, { outcome: Outcome; incidentId: string | null }>();
  readonly incidents = new Map<string, MemIncident>();
  private seq = 0;
  constructor(readonly config: GroupConfig) {}

  /** Detections become visible (committed). */
  arrive(ds: readonly CorrDetection[], createdAtMs: number, enrichment: EnrichmentStatus = 'enriched'): void {
    for (const d of ds) if (!this.known.has(d.detectionId)) this.known.set(d.detectionId, { ...d, createdAtMs, enrichment });
  }

  /** One pass: the queue is every known detection without an outcome. */
  pass(nowMs: number, batchSize = Infinity): void {
    const queue = [...this.known.values()].filter((d) => !this.outcomes.has(d.detectionId)).slice(0, batchSize);
    const pods = new Set<string>();
    for (const d of queue) {
      const c = classify(d, d.enrichment, nowMs - d.createdAtMs, this.config);
      if (c.kind === 'skip') this.outcomes.set(d.detectionId, { outcome: c.outcome, incidentId: null });
      if (c.kind === 'group') pods.add(d.podUid!);
    }
    for (const pod of [...pods].sort()) this.pod(pod, nowMs);
    for (const inc of this.incidents.values()) {
      if (inc.status === 'open' && statusAt(inc.lastMs, nowMs, this.config.quietMs) === 'closed') inc.status = 'closed';
    }
  }

  private pod(podUid: string, nowMs: number): void {
    const window = [...this.known.values()].filter((d) => d.podUid === podUid && isGroupable(d));
    const stored = [...this.incidents.values()].filter((i) => i.podUid === podUid && i.mergedInto === null);
    const plan = decidePod({ window, stored, prior: [], config: this.config, nowMs });
    const ids = new Map<number, string>();
    const resolve = (r: IncidentRef) => ('existing' in r ? r.existing : ids.get(r.new)!);
    for (const p of plan.incidents) if ('new' in p.ref) ids.set(p.ref.new, `inc-${++this.seq}`);
    for (const p of plan.incidents) {
      const id = resolve(p.ref);
      const old = this.incidents.get(id);
      const linked = p.session.linked;
      this.incidents.set(id, {
        id, podUid, firstDetectionId: linked[0]!.detectionId, firstMs: p.session.firstMs, lastMs: p.session.lastMs,
        createdAtMs: old?.createdAtMs ?? nowMs, status: p.status, detectionIds: linked.map((d) => d.detectionId),
        mergedInto: null, previousId: p.previous ? resolve(p.previous) : null,
        reopenCount: (old?.reopenCount ?? 0) + (p.reopened ? 1 : 0),
      });
      for (const m of p.mergedIds) {
        const merged = this.incidents.get(m)!;
        this.incidents.set(m, { ...merged, mergedInto: id, status: 'closed', detectionIds: [] });
      }
    }
    for (const [did, o] of plan.outcomes) this.outcomes.set(did, { outcome: o.outcome, incidentId: o.incident ? resolve(o.incident) : null });
  }

  live(): MemIncident[] {
    return [...this.incidents.values()].filter((i) => i.mergedInto === null);
  }

  /** The incidents as sets of detection ids, sorted: what "same incident" means across runs. */
  linkSets(): string[][] {
    return this.live().map((i) => [...i.detectionIds].sort()).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  }
}

// ---- Fixture -> incident facts, as the store will do it ----

export function realScoring() {
  const r = parseScoring(readFileSync(fileURLToPath(new URL('../../../rules/scoring.yaml', import.meta.url)), 'utf8'));
  if (!r.ok) throw new Error(r.error);
  return r.config;
}

/** The incidents a fixture produces in one pass (no stored state), per pod, in time order. */
export function fixtureIncidents(f: FixtureFile, posture: CorrDetection[] = []): IncidentFacts[] {
  const scoring = realScoring();
  const names = fixtureRuleNames(f);
  const out: IncidentFacts[] = [];
  for (const pod of f.pods) {
    const ds = fixtureDetections(f).filter((d) => d.podUid === pod.pod_uid);
    const sessions = groupPod(ds, { quietMs: 900_000, minOpenScore: 25, maxDetections: 5000 }).filter((s) => s.anchored);
    let previousLastMs: number | null = null;
    for (const session of sessions) {
      const linkedIds = new Set(session.linked.map((d) => d.detectionId));
      const events = fixtureTreeInputs(f, pod.pod_uid)
        .map((e) => ({ ...e, detectionIds: e.detectionIds.filter((id) => linkedIds.has(id)) }))
        .filter((e) => e.detectionIds.length > 0);
      out.push(
        materializeIncident(
          {
            session,
            pod: { podUid: pod.pod_uid, namespace: pod.namespace, podName: pod.pod_name, workloadKind: pod.workload_kind, workloadName: pod.workload_name },
            events, posture: posture.filter((p) => p.podUid === pod.pod_uid), ruleNames: names,
            previousLastMs: previousLastMs !== null && session.firstMs - previousLastMs <= 3_600_000 ? previousLastMs : null,
          },
          { scoring, maxDetections: 5000 },
        ),
      );
      previousLastMs = session.lastMs;
    }
  }
  return out;
}
