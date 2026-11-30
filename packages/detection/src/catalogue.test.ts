// The rule catalogue (rules/detections.yaml) against its fixtures.
// Every rule has exactly two fixtures in src/fixtures/: one event that must
// fire it and one near-miss that must not. This test fails if a rule is added
// without both, so the catalogue can never grow untested.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluate } from './evaluate.js';
import type { EventInput } from './fields.js';
import { compileRuleSet, formatIssue, type RuleSet, type SourceFile } from './load.js';

const RULES_DIR = fileURLToPath(new URL('../../../rules/', import.meta.url));
const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));
const NOW = new Date('2026-11-30T12:00:00Z');
const PROTECTED = new Set(['payments', 'platform']); // the PROTECTED_NAMESPACES default

interface Fixture {
  file: string;
  rule: string;
  case: 'fires' | 'near-miss';
  description: string;
  event: EventInput;
  score?: number;
  reason?: string;
}

function source(name: string, text?: string): SourceFile {
  return { name: `rules/${name}`, text: text ?? readFileSync(`${RULES_DIR}${name}`, 'utf8') };
}

function loadCatalogue(suppressionsText?: string, now = NOW) {
  return compileRuleSet({ rules: source('detections.yaml'), suppressions: source('suppressions.yaml', suppressionsText), now });
}

function catalogue(): RuleSet {
  const r = loadCatalogue();
  if (!r.ok) throw new Error(r.issues.map(formatIssue).join('\n'));
  return r.ruleSet;
}

const fixtures: Fixture[] = readdirSync(FIXTURES_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((file) => ({ file, ...(JSON.parse(readFileSync(`${FIXTURES_DIR}${file}`, 'utf8')) as Omit<Fixture, 'file'>) }));

const ruleSet = catalogue();
const fire = (event: EventInput) => evaluate(ruleSet, event, { now: NOW, protectedNamespaces: PROTECTED });

describe('rule catalogue', () => {
  it('loads with 20 rules, no errors and no warnings', () => {
    const r = loadCatalogue();
    expect(r.ok && r.warnings).toEqual([]);
    expect(ruleSet.rules.map((x) => x.id)).toEqual([
      ...Array.from({ length: 12 }, (_, i) => `KS-RT-${String(i + 1).padStart(3, '0')}`),
      ...Array.from({ length: 8 }, (_, i) => `KS-CFG-${String(i + 1).padStart(3, '0')}`),
    ]);
  });

  it('every rule has exactly one firing fixture and one near-miss, and nothing else', () => {
    const expected = ruleSet.rules.flatMap((r) => [`${r.id}.fires.json`, `${r.id}.near-miss.json`]).sort();
    expect(fixtures.map((f) => f.file)).toEqual(expected);
    for (const f of fixtures) expect(f.file).toBe(`${f.rule}.${f.case}.json`);
  });

  it('runtime rules apply only to runtime events, config rules only to watcher events', () => {
    for (const r of ruleSet.rules) expect(r.appliesTo).toBe(r.id.startsWith('KS-CFG-') ? 'k8s-watch' : 'runtime');
  });
});

describe('fixtures', () => {
  it.each(fixtures.map((f) => [`${f.rule} ${f.case === 'fires' ? 'fires     ' : 'near-miss '} ${f.description}`, f] as const))(
    '%s',
    (_name, f) => {
      const detections = fire(f.event);
      const mine = detections.find((d) => d.rule_id === f.rule);
      if (f.case === 'near-miss') {
        expect(mine, `${f.rule} must not fire`).toBeUndefined();
        return;
      }
      expect(mine, `${f.rule} must fire`).toBeDefined();
      if (!mine) return;
      // The breakdown always explains the score exactly.
      expect(mine.score_breakdown.reduce((t, c) => t + c.delta, 0)).toBe(mine.score_final);
      if (f.score !== undefined) expect(mine.score_final).toBe(f.score);
      if (f.reason !== undefined) expect(mine.reason).toBe(f.reason);
      expect(mine.reason).not.toMatch(/[{}]/); // every placeholder was filled
    },
  );
});

describe('suppressions with the real catalogue', () => {
  const sup = (fields: Partial<Record<'rule_ids' | 'scope' | 'created_at' | 'expires_at', string>> = {}) => {
    const s = {
      rule_ids: '[KS-CFG-006]',
      scope: '{ namespace: legacy, workload_name: old-cache }',
      created_at: '2026-11-30',
      expires_at: '2027-01-31',
      ...fields,
    };
    return `suppressions:
  - id: SUP-001
    rule_ids: ${s.rule_ids}
    scope: ${s.scope}
    reason: "Pinned to latest until the Q1 migration"
    created_by: platform-team
    created_at: ${s.created_at}
    expires_at: ${s.expires_at}
`;
  };
  const unpinned = fixtures.find((f) => f.file === 'KS-CFG-006.fires.json')!.event;
  const withSup = (text: string, now = NOW) => {
    const r = loadCatalogue(text, now);
    if (!r.ok) throw new Error(r.issues.map(formatIssue).join('\n'));
    return { ...r, run: (event: EventInput) => evaluate(r.ruleSet, event, { now, protectedNamespaces: PROTECTED }) };
  };

  it('the shipped suppressions file has no active entries', () => {
    expect(ruleSet.suppressions).toEqual([]);
  });

  it('the commented example in suppressions.yaml is valid when uncommented', () => {
    const text = readFileSync(`${RULES_DIR}suppressions.yaml`, 'utf8');
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith('# Example'));
    expect(start).toBeGreaterThan(-1);
    const example = lines
      .slice(start + 1)
      .filter((line) => /^# {2}/.test(line))
      .map((line) => line.slice(1))
      .join('\n');
    const r = withSup(`suppressions:\n${example}\n`);
    expect(r.ruleSet.suppressions.map((s) => s.id)).toEqual(['SUP-001']);
  });

  it('a matching suppression marks the detection suppressed but keeps it', () => {
    const [d] = withSup(sup()).run(unpinned).filter((x) => x.rule_id === 'KS-CFG-006');
    expect(d).toMatchObject({ suppressed: true, suppression_id: 'SUP-001', score_final: 15 });
  });

  it('only the named rule and scope are suppressed', () => {
    const { run } = withSup(sup());
    const noLimits = fixtures.find((f) => f.file === 'KS-CFG-007.fires.json')!.event;
    expect(run(noLimits).find((d) => d.rule_id === 'KS-CFG-007')?.suppressed).toBe(false);
    expect(run({ ...unpinned, workload_name: 'other-cache' }).find((d) => d.rule_id === 'KS-CFG-006')?.suppressed).toBe(false);
  });

  it('a suppression stops applying after its expiry day, even without a reload', () => {
    const r = withSup(sup());
    const at = (iso: string) =>
      evaluate(r.ruleSet, unpinned, { now: new Date(iso), protectedNamespaces: PROTECTED }).find((d) => d.rule_id === 'KS-CFG-006');
    expect(at('2027-01-31T23:59:59Z')?.suppressed).toBe(true);
    expect(at('2027-02-01T00:00:00Z')?.suppressed).toBe(false);
  });

  it('an expired entry is ignored at load, with a warning naming it', () => {
    const r = withSup(sup({ created_at: '2026-09-01', expires_at: '2026-10-01' }));
    expect(r.ruleSet.suppressions).toEqual([]);
    expect(r.warnings).toEqual(['rules/suppressions.yaml: suppression SUP-001 expired on 2026-10-01 and is ignored']);
  });

  it('rejects an expiry more than 90 days out, a global scope and an unknown rule', () => {
    const errors = (text: string) => {
      const r = loadCatalogue(text);
      return r.ok ? [] : r.issues.map(formatIssue);
    };
    expect(errors(sup({ expires_at: '2027-03-30' }))).toEqual([
      'rules/suppressions.yaml: SUP-001: expires_at: is 120 days after created_at; the maximum is 90',
    ]);
    expect(errors(sup({ scope: '{}' }))[0]).toMatch(/global suppressions are not allowed/);
    expect(errors(sup({ rule_ids: '[KS-CFG-066]' }))).toEqual(['rules/suppressions.yaml: SUP-001: rule_ids: unknown rule id KS-CFG-066']);
  });
});
