// Test helpers: load the committed fixtures and shuffle with a seeded generator.
// Used only by *.test.ts files; not exported from index.ts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ProcessFields } from './process.js';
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
