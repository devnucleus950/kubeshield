import { describe, expect, it } from 'vitest';
import { classify, decidePod, groupPod, statusAt, type GroupConfig } from './group.js';
import { fixtureDetections, loadFixture, MemoryCorrelator, shuffle } from './testing.js';
import type { CorrDetection } from './types.js';

const QUIET = 900_000;
const CONFIG: GroupConfig = { quietMs: QUIET, minOpenScore: 25, maxDetections: 5000, waitEnrichMs: 600_000, linkBackMs: 3_600_000 };
const T0 = Date.parse('2026-01-15T14:00:00.000Z');
const POD = 'pod-a';

let n = 0;
function det(atSec: number, score: number, opts: Partial<CorrDetection> = {}): CorrDetection {
  n++;
  return {
    detectionId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    ruleId: 'KS-RT-001', stage: 'execution', score, kind: 'runtime', suppressed: false, reason: 'r',
    eventId: `e-${n}`, eventTimeMs: T0 + atSec * 1000, podUid: POD, ...opts,
  };
}
const ids = (ds: readonly CorrDetection[]) => ds.map((d) => d.detectionId);
/** A correlator run: everything arrives at once, one pass at `now`. */
function runOnce(ds: CorrDetection[], nowSec = 10_000, config = CONFIG): MemoryCorrelator {
  const m = new MemoryCorrelator(config);
  m.arrive(ds, T0);
  m.pass(T0 + nowSec * 1000);
  return m;
}

describe('groupPod (sessionization)', () => {
  it('one high detection gives one incident', () => {
    const m = runOnce([det(0, 50)]);
    expect(m.live()).toHaveLength(1);
  });

  it('only low detections give none, each skipped_low', () => {
    const low = [det(0, 10), det(5, 24)];
    const m = runOnce(low);
    expect(m.live()).toHaveLength(0);
    for (const d of low) expect(m.outcomes.get(d.detectionId)?.outcome).toBe('skipped_low');
  });

  it('low then high inside the gap: one incident with both', () => {
    const low = det(0, 10);
    const high = det(60, 70);
    const m = runOnce([low, high]);
    expect(m.linkSets()).toEqual([[low.detectionId, high.detectionId].sort()]);
    expect(m.outcomes.get(low.detectionId)?.outcome).toBe('linked');
  });

  it('a gap of exactly the quiet period stays joined; one millisecond more splits', () => {
    const a = det(0, 50);
    const exact = { ...det(0, 50), eventTimeMs: a.eventTimeMs + QUIET };
    expect(groupPod([a, exact], CONFIG)).toHaveLength(1);
    const over = { ...det(0, 50), eventTimeMs: a.eventTimeMs + QUIET + 1 };
    expect(groupPod([a, over], CONFIG)).toHaveLength(2);
    const second = { ...det(0, 50), eventTimeMs: a.eventTimeMs + QUIET + 1000 };
    expect(groupPod([a, second], CONFIG)).toHaveLength(2);
  });

  it('ties in event time are broken by detection id, never by input order', () => {
    const a = det(0, 50);
    const b = { ...det(0, 30), eventTimeMs: a.eventTimeMs };
    expect(ids(groupPod([b, a], CONFIG)[0]!.detections)).toEqual(ids([a, b]));
  });

  it('two pods interleaved give two incidents, each with only its own detections', () => {
    const f = loadFixture('two-pods');
    const ds = fixtureDetections(f);
    const m = runOnce(ds);
    expect(m.live()).toHaveLength(2);
    for (const inc of m.live()) {
      const pods = new Set(inc.detectionIds.map((id) => ds.find((d) => d.detectionId === id)!.podUid));
      expect(pods.size).toBe(1);
      expect(inc.detectionIds).toHaveLength(9);
    }
  });

  it('a posture detection never opens one', () => {
    const p = det(0, 95, { kind: 'posture', ruleId: 'KS-CFG-001', stage: 'privilege_escalation' });
    const m = runOnce([p]);
    expect(m.live()).toHaveLength(0);
    expect(m.outcomes.get(p.detectionId)?.outcome).toBe('skipped_posture');
  });

  it('a suppressed detection neither opens nor joins one', () => {
    const s = det(0, 90, { suppressed: true });
    const high = det(10, 50);
    const m = runOnce([s, high]);
    expect(m.linkSets()).toEqual([[high.detectionId]]);
    expect(m.outcomes.get(s.detectionId)?.outcome).toBe('skipped_suppressed');
  });

  it('the cap, with a tiny configured value: links stop at the cap, the rest are skipped_cap', () => {
    const ds = [det(0, 50), det(1, 10), det(2, 10), det(3, 10)];
    const m = runOnce(ds, 10_000, { ...CONFIG, maxDetections: 2 });
    expect(m.linkSets()).toEqual([ids(ds.slice(0, 2)).sort()]);
    expect(ds.slice(2).map((d) => m.outcomes.get(d.detectionId)?.outcome)).toEqual(['skipped_cap', 'skipped_cap']);
    const s = groupPod(ds, { ...CONFIG, maxDetections: 2 })[0]!;
    expect(s.capped).toHaveLength(2);
    expect(s.lastMs).toBe(ds[3]!.eventTimeMs); // dropped detections still count as activity
  });
});

describe('the live loop (decidePod driven batch by batch)', () => {
  it('a late detection with an earlier time extends the start; the incident keeps its identity', () => {
    const m = new MemoryCorrelator(CONFIG);
    const b = det(600, 50);
    m.arrive([b], T0);
    m.pass(T0 + 601_000);
    const [inc] = m.live();
    const early = det(300, 20); // arrives later, happened earlier
    m.arrive([early], T0);
    m.pass(T0 + 602_000);
    expect(m.live()).toHaveLength(1);
    expect(m.live()[0]!.id).toBe(inc!.id);
    expect(m.live()[0]!.firstMs).toBe(early.eventTimeMs);
    expect(m.live()[0]!.firstDetectionId).toBe(early.detectionId);
  });

  it('a late detection that bridges two incidents merges them: the older survives, the newer is merged_into it', () => {
    const f = loadFixture('late-bridge');
    const m = new MemoryCorrelator(CONFIG);
    const bursts = fixtureDetections(f, 'bursts');
    m.arrive(bursts, T0);
    m.pass(Date.parse(f.start) + 30 * 60_000);
    expect(m.live()).toHaveLength(2);
    const [older, newer] = [...m.live()].sort((a, b) => a.firstMs - b.firstMs);
    expect(newer!.previousId).toBe(older!.id); // link back while separate

    m.arrive(fixtureDetections(f, 'late'), T0);
    m.pass(Date.parse(f.start) + 31 * 60_000);
    expect(m.live()).toHaveLength(1);
    expect(m.live()[0]!.id).toBe(older!.id);
    expect(m.incidents.get(newer!.id)).toMatchObject({ mergedInto: older!.id, status: 'closed', detectionIds: [] });
    expect(m.live()[0]!.detectionIds).toHaveLength(f.detections.length);
    for (const d of f.detections) expect(m.outcomes.get(d.detection_id)).toEqual({ outcome: 'linked', incidentId: older!.id });
  });

  it('a late detection reopens a closed incident: open again, reopen_count 1', () => {
    const m = new MemoryCorrelator(CONFIG);
    const a = det(0, 50);
    m.arrive([a], T0);
    m.pass(T0 + 1000);
    m.pass(T0 + QUIET + 2000); // silence: closed
    expect(m.live()[0]!.status).toBe('closed');
    // An event from 10 minutes later, delivered late, but recent relative to now.
    const late = det(QUIET / 1000 - 60, 30);
    m.arrive([late], T0);
    m.pass(T0 + QUIET + 3000);
    expect(m.live()[0]).toMatchObject({ status: 'open', reopenCount: 1 });
  });

  it('a late detection that is itself old extends a closed incident without reopening it', () => {
    const m = new MemoryCorrelator(CONFIG);
    m.arrive([det(0, 50)], T0);
    m.pass(T0 + 1000);
    m.pass(T0 + 10 * QUIET);
    m.arrive([det(30, 30)], T0);
    m.pass(T0 + 10 * QUIET + 1000);
    expect(m.live()[0]).toMatchObject({ status: 'closed', reopenCount: 0 });
    expect(m.live()[0]!.detectionIds).toHaveLength(2);
  });

  it('the same detection delivered twice changes nothing', () => {
    const d = det(0, 50);
    const m = new MemoryCorrelator(CONFIG);
    m.arrive([d], T0);
    m.pass(T0 + 1000);
    const before = structuredClone([...m.incidents.values()]);
    m.arrive([{ ...d }], T0); // a duplicate delivery
    m.pass(T0 + 1000);
    expect([...m.incidents.values()]).toEqual(before);
    // And decidePod itself ignores duplicates in its input.
    const plan = decidePod({ window: [d, { ...d }], stored: [], prior: [], config: CONFIG, nowMs: T0 });
    expect(plan.incidents[0]!.session.detections).toHaveLength(1);
  });

  it('unenriched detections wait, then are skipped; not_applicable is skipped at once', () => {
    const missing = det(0, 80, { podUid: null });
    expect(classify(missing, 'missing', 599_999, CONFIG)).toEqual({ kind: 'wait' });
    expect(classify(missing, 'missing', 600_000, CONFIG)).toEqual({ kind: 'skip', outcome: 'skipped_unenriched' });
    expect(classify(missing, 'not_applicable', 0, CONFIG)).toEqual({ kind: 'skip', outcome: 'skipped_unenriched' });

    const m = new MemoryCorrelator(CONFIG);
    m.arrive([missing], T0, 'missing');
    m.pass(T0 + 60_000);
    expect(m.outcomes.has(missing.detectionId)).toBe(false); // still in the queue
    m.pass(T0 + 600_000);
    expect(m.outcomes.get(missing.detectionId)?.outcome).toBe('skipped_unenriched');
    expect(m.live()).toHaveLength(0);
  });

  it('link back is set only inside its window', () => {
    const linkBackMs = 3_600_000;
    const first = det(0, 50);
    const inside = { ...det(0, 50), eventTimeMs: first.eventTimeMs + linkBackMs }; // gap exactly the window
    const plan = decidePod({ window: [first, inside], stored: [], prior: [], config: CONFIG, nowMs: T0 + 99 * linkBackMs });
    expect(plan.incidents.map((p) => p.previous)).toEqual([null, { new: 0 }]);

    const outside = { ...det(0, 50), eventTimeMs: first.eventTimeMs + linkBackMs + 1 };
    const plan2 = decidePod({ window: [first, outside], stored: [], prior: [], config: CONFIG, nowMs: T0 + 99 * linkBackMs });
    expect(plan2.incidents.map((p) => p.previous)).toEqual([null, null]);

    // An earlier incident outside the loaded window counts too.
    const prior = [{ id: 'old', firstMs: first.eventTimeMs - 100_000, lastMs: first.eventTimeMs - 2_000_000 }];
    const plan3 = decidePod({ window: [first], stored: [], prior, config: CONFIG, nowMs: T0 });
    expect(plan3.incidents[0]!.previous).toEqual({ existing: 'old' });
  });

  it('status follows event time and the injected clock: closed only when silence exceeds the quiet period', () => {
    expect(statusAt(T0, T0 + QUIET, QUIET)).toBe('open');
    expect(statusAt(T0, T0 + QUIET + 1, QUIET)).toBe('closed');
  });
});

describe('fixtures through the live loop', () => {
  it('kill-chain: exactly one incident with all 9 detections', () => {
    const f = loadFixture('kill-chain');
    const m = runOnce(fixtureDetections(f));
    expect(m.linkSets()).toEqual([f.detections.map((d) => d.detection_id).sort()]);
  });

  it('benign-noise: zero incidents, every detection skipped_low', () => {
    const f = loadFixture('benign-noise');
    const m = runOnce(fixtureDetections(f));
    expect(m.live()).toHaveLength(0);
    for (const d of f.detections) expect(m.outcomes.get(d.detection_id)?.outcome).toBe('skipped_low');
  });

  it('pid-reuse: one incident', () => {
    expect(runOnce(fixtureDetections(loadFixture('pid-reuse'))).live()).toHaveLength(1);
  });
});

describe('properties', () => {
  const all = [
    ...fixtureDetections(loadFixture('kill-chain')),
    ...fixtureDetections(loadFixture('late-bridge')).map((d) => ({ ...d, podUid: 'pod-late' })),
    det(0, 10), det(QUIET / 1000, 30), det(2 * QUIET / 1000 + 1, 60), // boundary cases
  ];
  const podA = all.filter((d) => d.podUid === all[0]!.podUid);

  it('PROPERTY: the same detections in 20 shuffled orders give identical sessions', () => {
    const expected = groupPod(podA, CONFIG);
    for (let seed = 1; seed <= 20; seed++) expect(groupPod(shuffle(podA, seed), CONFIG)).toEqual(expected);
  });

  it('PROPERTY: delivered in 20 shuffled orders and random batch sizes, the live loop ends with the same incidents as one pass over everything', () => {
    const rebuild = runOnce(all).linkSets();
    for (let seed = 1; seed <= 20; seed++) {
      const m = new MemoryCorrelator(CONFIG);
      const order = shuffle(all, seed);
      let i = 0;
      let t = T0;
      while (i < order.length) {
        const size = 1 + (seed * 7 + i) % 5;
        m.arrive(order.slice(i, i + size), t);
        i += size;
        t += 1000;
        m.pass(t, 3);
      }
      while ([...m.known.keys()].some((k) => !m.outcomes.has(k))) m.pass((t += 1000), 3);
      expect(m.linkSets()).toEqual(rebuild);
    }
  });
});
