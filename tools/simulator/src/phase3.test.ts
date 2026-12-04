import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { falcoEventSchema } from '@kubeshield/shared';
import { FIXTURE_SCENARIOS, FIXTURES_DIR, generateAll } from './fixtures.js';
import { buildPlan, type PlanItem } from './plan.js';
import { findScenario } from './scenarios/index.js';

const START = new Date('2026-11-24T10:00:00.000Z');
const plan = (name: string, extra: Partial<Parameters<typeof buildPlan>[1]> = {}): PlanItem[] =>
  buildPlan(findScenario(name)!, { count: 1, seed: 42, namespace: 'payments', start: START, ...extra });
const fields = (i: PlanItem) => (JSON.parse(i.body) as { output_fields: Record<string, unknown> }).output_fields;
const timeMs = (i: PlanItem) => Date.parse((JSON.parse(i.body) as { time: string }).time);

describe('Phase 3 scenarios carry process lineage', () => {
  for (const { name } of FIXTURE_SCENARIOS) {
    it(`${name}: every event has pid, parent pid (both views), name, parent name, exe path, command line and time`, () => {
      for (const item of plan(name)) {
        const f = fields(item);
        expect(falcoEventSchema.safeParse(JSON.parse(item.body)).success).toBe(true);
        for (const key of ['proc.pid', 'proc.ppid', 'proc.vpid', 'proc.pvpid', 'proc.name', 'proc.pname', 'proc.exepath', 'proc.cmdline']) {
          expect(f[key], `${name} ${item.label} ${key}`).not.toBeUndefined();
        }
      }
    });
  }

  it('kill-chain: bash 214 under sh 1, and every later process a child of bash', () => {
    const items = plan('kill-chain');
    expect(items).toHaveLength(6);
    const [shell, ...rest] = items.map(fields);
    expect(shell).toMatchObject({ 'proc.name': 'bash', 'proc.vpid': 214, 'proc.pvpid': 1, 'proc.pname': 'sh' });
    for (const f of rest) expect(f).toMatchObject({ 'proc.pvpid': 214, 'proc.pname': 'bash' });
    expect(rest.map((f) => f['proc.vpid'])).toEqual([217, 218, 220, 221, 222]);
  });

  it('--at and --spread set the event times exactly', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    const items = plan('kill-chain', { start: at, spreadMs: 2000 });
    expect(items.map((i) => timeMs(i) - at.getTime())).toEqual([0, 2000, 4000, 6000, 8000, 10000]);
  });

  it('two-pods interleaves two containers in time', () => {
    const items = plan('two-pods');
    const ids = items.map((i) => fields(i)['container.id']);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).not.toBe(ids[1]); // alternates
    const times = items.map(timeMs);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('pid-reuse: pid 4242 twice, same parent, different command', () => {
    const reused = plan('pid-reuse').map(fields).filter((f) => f['proc.vpid'] === 4242);
    expect(reused).toHaveLength(2);
    expect(new Set(reused.map((f) => f['proc.pvpid']))).toEqual(new Set([214]));
    expect(reused[0]!['proc.cmdline']).not.toBe(reused[1]!['proc.cmdline']);
  });

  it('late-bridge: the late event is sent last but timed inside the gap; --part splits it', () => {
    const items = plan('late-bridge', { gapMs: 30_000, spreadMs: 3000 });
    expect(items.map((i) => i.part)).toEqual(['bursts', 'bursts', 'bursts', 'bursts', 'late']);
    const t = items.map((i) => timeMs(i) - START.getTime());
    expect(t).toEqual([0, 3000, 30_000, 33_000, 16_500]);
    expect(plan('late-bridge', { gapMs: 30_000, part: 'late' })).toHaveLength(1);
    expect(plan('late-bridge', { gapMs: 30_000, part: 'bursts' })).toHaveLength(4);
  });

  it('benign-noise has about 30 events from one container', () => {
    const items = plan('benign-noise');
    expect(items.length).toBe(30);
    expect(new Set(items.map((i) => fields(i)['container.id'])).size).toBe(1);
  });
});

describe('fixtures', () => {
  it('regenerating them changes nothing (run npm run fixtures:gen after a rule or scenario change)', async () => {
    for (const [file, text] of await generateAll()) {
      expect(await readFile(`${FIXTURES_DIR}/${file}`, 'utf8'), file).toBe(text);
    }
  });

  it('kill-chain: at least 4 distinct stages; benign-noise: nothing scores 25 or more', async () => {
    const all = await generateAll();
    const kc = JSON.parse(all.get('kill-chain.json')!) as { detections: { stage: string; score: number }[] };
    expect(new Set(kc.detections.map((d) => d.stage)).size).toBeGreaterThanOrEqual(4);
    const bn = JSON.parse(all.get('benign-noise.json')!) as { detections: { score: number }[] };
    expect(bn.detections.length).toBeGreaterThan(0);
    expect(bn.detections.every((d) => d.score < 25)).toBe(true);
  });
});
