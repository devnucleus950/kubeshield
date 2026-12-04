import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { groupPod } from './group.js';
import { activePosture, bandFor, logicVersion, orderStages, parseScoring, scoreIncident, type RiskResult, type ScoringConfig } from './score.js';
import { fixtureDetections, loadFixture } from './testing.js';
import type { CorrDetection } from './types.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const loaded = parseScoring(readFileSync(`${ROOT}rules/scoring.yaml`, 'utf8'));
if (!loaded.ok) throw new Error(loaded.error);
const CONFIG = loaded.config;

const lines = (r: RiskResult) => r.factors.map((f) => [f.key, f.points]);
const sum = (r: RiskResult) => r.factors.reduce((s, f) => s + f.points, 0);
let n = 0;
const det = (ruleId: string, stage: string, score: number, t = n): CorrDetection => ({
  detectionId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, ruleId, stage, score, kind: 'runtime',
  suppressed: false, reason: '', eventId: `e${n}`, eventTimeMs: t * 1000, podUid: 'p',
});

describe('rules/scoring.yaml', () => {
  it('stage_order is exactly the stages the runtime rules use (posture excluded)', () => {
    const rules = (parse(readFileSync(`${ROOT}rules/detections.yaml`, 'utf8')) as { rules: { stage: string; category: string }[] }).rules;
    const used = new Set(rules.filter((r) => r.category !== 'config_violation').map((r) => r.stage));
    used.delete('posture');
    for (const stage of used) expect(CONFIG.stage_order, `missing ${stage}`).toContain(stage);
    for (const stage of CONFIG.stage_order) expect(used.has(stage), `${stage} is used by no runtime rule`).toBe(true);
  });

  it('stage_order follows the attack order of the shared STAGES list', async () => {
    const { STAGES } = await import('@kubeshield/shared');
    const ranks = CONFIG.stage_order.map((s) => (STAGES as readonly string[]).indexOf(s));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
  });

  it('bands are Phase 2 bands', () => {
    expect([0, 24, 25, 49, 50, 74, 75, 100].map((s) => bandFor(s, CONFIG.bands))).toEqual(['low', 'low', 'medium', 'medium', 'high', 'high', 'critical', 'critical']);
  });
});

describe('parseScoring rejects bad files with a message', () => {
  const good = readFileSync(`${ROOT}rules/scoring.yaml`, 'utf8');
  it.each([
    ['unknown top-level key', good + '\nsurprise: 1\n', /surprise|Unrecognized/i],
    ['unknown factor key', good.replace('repeat: { points_per_extra: 2', 'repeat: { bonus: 1, points_per_extra: 2'), /bonus|Unrecognized/i],
    ['negative number', good.replace('points: 10', 'points: -10'), /progression/],
    ['fraction', good.replace('points_per_check: 5', 'points_per_check: 2.5'), /posture/],
    ['bands not ascending', good.replace('high: 50', 'high: 20'), /ascending/],
    ['broken YAML', 'version: [1', /YAML/],
    ['duplicate stage', good.replace('  - discovery\n', '  - discovery\n  - discovery\n'), /duplicate/],
  ])('%s', (_name, text, message) => {
    const r = parseScoring(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(message);
  });
  it('the real file is valid and versioned', () => {
    expect(logicVersion(CONFIG)).toBe('p3.1+scoring.v1');
  });
});

describe('scoreIncident: the brief examples', () => {
  // The brief's illustrative stage names; this test uses its own stage order.
  const example: ScoringConfig = { ...CONFIG, stage_order: ['execution', 'discovery', 'credential_access', 'exfiltration'] };

  it('worked example: 80 + 24 + 10 + 2 + 5 = 121, clamped by -21 to 100 critical', () => {
    const ds = [det('A', 'execution', 55, 1), det('B', 'discovery', 30, 2), det('C', 'credential_access', 70, 3), det('D', 'exfiltration', 80, 4), det('B', 'discovery', 30, 5)];
    const r = scoreIncident({ detections: ds, postureRuleIds: ['KS-CFG-001'] }, example);
    expect(lines(r)).toEqual([['base', 80], ['stage_spread', 24], ['progression', 10], ['repeat', 2], ['posture', 5], ['clamp', -21]]);
    expect(r).toMatchObject({ score: 100, band: 'critical' });
    expect(sum(r)).toBe(100);
    expect(r.factors.find((f) => f.key === 'progression')!.detail).toMatchObject({ forward_moves: 3 });
  });

  it('contrast: one medium detection of 30 is base 30 and nothing else', () => {
    const r = scoreIncident({ detections: [det('A', 'execution', 30)], postureRuleIds: [] }, example);
    expect(lines(r)).toEqual([['base', 30]]);
    expect(r).toMatchObject({ score: 30, band: 'medium' });
  });
});

describe('scoreIncident: hand-calculated scores for every scenario (real Phase 2 rule scores)', () => {
  const score = (ds: CorrDetection[], posture: string[] = []) => scoreIncident({ detections: ds, postureRuleIds: posture }, CONFIG);

  it('kill-chain: 80 + 24 + 10 + 6 = 120, clamp -20 -> 100 critical', () => {
    // base KS-RT-004 80; 4 stages (+24); first appearances execution, discovery,
    // credential_access, command_and_control = ranks 0, 5, 4, 6: two forward moves (+10);
    // KS-RT-012, KS-RT-002 and KS-RT-006 each fired twice: 3 extras (+6).
    const r = score(fixtureDetections(loadFixture('kill-chain')));
    expect(lines(r)).toEqual([['base', 80], ['stage_spread', 24], ['progression', 10], ['repeat', 6], ['clamp', -20]]);
    expect(r).toMatchObject({ score: 100, band: 'critical' });
  });

  it('two-pods: each pod 100 critical; the privileged pod with 3 posture findings adds +15 (still clamped)', () => {
    const f = loadFixture('two-pods');
    const all = fixtureDetections(f);
    for (const pod of f.pods) {
      const r = score(all.filter((d) => d.podUid === pod.pod_uid), pod.privileged ? ['KS-CFG-001', 'KS-CFG-003', 'KS-CFG-008'] : []);
      expect(r.score).toBe(100);
      if (pod.privileged) expect(lines(r)).toEqual([['base', 80], ['stage_spread', 24], ['progression', 10], ['repeat', 6], ['posture', 15], ['clamp', -35]]);
    }
  });

  it('pid-reuse: 80 + 16 = 96 critical, no progression (execution -> c2 -> credential_access is one forward move)', () => {
    const r = score(fixtureDetections(loadFixture('pid-reuse')));
    expect(lines(r)).toEqual([['base', 80], ['stage_spread', 16]]);
    expect(r).toMatchObject({ score: 96, band: 'critical' });
  });

  it('late-bridge: first burst 55 + 8 = 63 high; second 80 + 8 = 88 critical; merged 80 + 24 + 2 = 106 -> 100', () => {
    const f = loadFixture('late-bridge');
    const sessions = groupPod(fixtureDetections(f, 'bursts'), { quietMs: 900_000, minOpenScore: 25, maxDetections: 5000 });
    expect(sessions).toHaveLength(2);
    const a = score(sessions[0]!.linked);
    expect(lines(a)).toEqual([['base', 55], ['stage_spread', 8]]);
    expect(a).toMatchObject({ score: 63, band: 'high' });
    const b = score(sessions[1]!.linked);
    // credential_access then command_and_control: one forward move, below the minimum of 2
    expect(lines(b)).toEqual([['base', 80], ['stage_spread', 8]]);
    expect(b).toMatchObject({ score: 88, band: 'critical' });
    const merged = score(fixtureDetections(f));
    // execution, command_and_control, discovery, credential_access: ranks 0, 6, 5, 4 = one forward move
    expect(lines(merged)).toEqual([['base', 80], ['stage_spread', 24], ['repeat', 2], ['clamp', -6]]);
    expect(merged.score).toBe(100);
  });

  it('benign-noise: if it formed an incident it would be base 20, low (it never does: no anchor)', () => {
    const r = score(fixtureDetections(loadFixture('benign-noise')));
    expect(lines(r)).toEqual([['base', 20], ['repeat', 10]]); // 10 occurrences of KS-RT-006: 9 extras, capped at +10
    expect(r).toMatchObject({ score: 30, band: 'medium' });
  });

  it('every breakdown adds up to its score, and every line before clamp adds up to the raw total', () => {
    for (const name of ['kill-chain', 'two-pods', 'pid-reuse', 'late-bridge'] as const) {
      const r = score(fixtureDetections(loadFixture(name)), ['KS-CFG-001']);
      expect(sum(r)).toBe(r.score);
      const clamp = r.factors.find((f) => f.key === 'clamp');
      if (clamp) expect(r.factors.filter((f) => f.key !== 'clamp').reduce((s, f) => s + f.points, 0)).toBe(clamp.detail.raw_total);
    }
  });
});

describe('scoreIncident: caps and factors', () => {
  it('stage_spread, repeat and posture stop at their max', () => {
    const ds = [
      ...['execution', 'persistence', 'privilege_escalation', 'defense_evasion', 'credential_access', 'discovery'].map((s, i) => det(`R${i}`, s, 10, i)),
      ...Array.from({ length: 20 }, (_, i) => det('R0', 'execution', 10, 100 + i)),
    ];
    const r = scoreIncident({ detections: ds, postureRuleIds: ['a', 'b', 'c', 'd', 'e'] }, CONFIG);
    expect(r.factors.find((f) => f.key === 'stage_spread')!.points).toBe(24);
    expect(r.factors.find((f) => f.key === 'repeat')!.points).toBe(10);
    expect(r.factors.find((f) => f.key === 'posture')!.points).toBe(15);
  });

  it('progression is decided by first appearance in time, not input order', () => {
    const ds = [det('A', 'command_and_control', 50, 3), det('B', 'execution', 50, 1), det('C', 'credential_access', 50, 2)];
    expect(scoreIncident({ detections: ds, postureRuleIds: [] }, CONFIG).factors.map((f) => f.key)).toContain('progression');
    expect(scoreIncident({ detections: [...ds].reverse(), postureRuleIds: [] }, CONFIG)).toEqual(scoreIncident({ detections: ds, postureRuleIds: [] }, CONFIG));
  });

  it('a duplicated posture rule counts once', () => {
    const r = scoreIncident({ detections: [det('A', 'execution', 40)], postureRuleIds: ['KS-CFG-001', 'KS-CFG-001'] }, CONFIG);
    expect(r.factors.find((f) => f.key === 'posture')!.points).toBe(5);
  });

  it('orderStages puts unknown stages last', () => {
    expect(orderStages(['command_and_control', 'impact', 'execution'], CONFIG.stage_order)).toEqual(['execution', 'command_and_control', 'impact']);
  });
});

describe('activePosture', () => {
  const p = (ruleId: string, t: number, suppressed = false) => ({ ruleId, eventTimeMs: t, suppressed });
  it('counts findings at or before the incident end; with lookback 0 there is no age limit', () => {
    expect(activePosture([p('B', 10), p('A', 0), p('C', 101), p('A', 5)], 100, 0)).toEqual(['A', 'B']);
  });
  it('with a lookback, only findings within it', () => {
    expect(activePosture([p('A', 0), p('B', 95_000)], 100_000, 10)).toEqual(['B']);
  });
  it('ignores suppressed findings', () => {
    expect(activePosture([p('A', 0, true)], 100, 0)).toEqual([]);
  });
});
