import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileRuleSet, formatIssue, loadRuleFiles, RuleSetHolder, type LoadResult } from './load.js';

const RULE = `
  - id: KS-RT-004
    version: 1
    name: Sensitive credential file read
    category: sensitive_file_access
    stage: credential_access
    base_score: 70
    applies_to: runtime
    when:
      all:
        - { field: file_path, op: in_glob, value: ["/etc/shadow", "/root/.ssh/**"] }
        - { not: { field: proc_name, op: in, value: ["sshd"] } }
    modifiers:
      - { when: { field: namespace_protected, op: eq, value: true }, add: 10, label: protected namespace }
    reason: "{proc_name} read {file_path} in {workload_name} ({namespace})."
`;
const RULES = `version: 1\nrules:${RULE}`;
const NO_SUPPRESSIONS = 'suppressions: []\n';
const NOW = new Date('2026-11-27T12:00:00Z');

function load(rules: string, suppressions = NO_SUPPRESSIONS, now = NOW): LoadResult {
  return compileRuleSet({
    rules: { name: 'detections.yaml', text: rules },
    suppressions: { name: 'suppressions.yaml', text: suppressions },
    now,
  });
}

/** Loads text that must fail, and returns the issues as printed messages. */
function errors(rules: string, suppressions = NO_SUPPRESSIONS): string[] {
  const r = load(rules, suppressions);
  expect(r.ok).toBe(false);
  return r.ok ? [] : r.issues.map(formatIssue);
}

/** The example rule with one line replaced. */
const withLine = (from: string, to: string) => {
  expect(RULES).toContain(from);
  return RULES.replace(from, to);
};

describe('loading rules', () => {
  it('loads the example rule from the brief', () => {
    const r = load(RULES);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ruleSet.rules.map((x) => x.id)).toEqual(['KS-RT-004']);
    expect(r.ruleSet.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it('an unknown field names the rule and the field', () => {
    expect(errors(withLine('field: file_path, op: in_glob', 'field: fle_path, op: in_glob'))).toEqual([
      'detections.yaml: KS-RT-004: when.all[0].field: unknown field "fle_path"',
    ]);
  });

  it('a typo in a rule key names the rule and the key', () => {
    const msgs = errors(withLine('    category: sensitive', '    catgory: sensitive'));
    expect(msgs).toContain('detections.yaml: KS-RT-004: (top level): Unrecognized key: "catgory"');
    expect(msgs).toContainEqual(expect.stringMatching(/^detections\.yaml: KS-RT-004: category: /));
  });

  it('a score above 100 is rejected', () => {
    const [msg] = errors(withLine('base_score: 70', 'base_score: 101'));
    expect(msg).toMatch(/^detections\.yaml: KS-RT-004: base_score: /);
  });

  it('a regular-expression operator is rejected', () => {
    expect(errors(withLine('op: in_glob, value: ["/etc/shadow", "/root/.ssh/**"]', 'op: regex, value: "^/etc/(shadow|gshadow)$"'))).toEqual([
      'detections.yaml: KS-RT-004: when.all[0].op: "regex" is not allowed: there is no regular-expression operator (use prefix, glob or in_glob)',
    ]);
  });

  it('a duplicate rule id is rejected', () => {
    expect(errors(`version: 1\nrules:${RULE}${RULE}`)).toEqual(['detections.yaml: KS-RT-004: id: duplicate rule id (also rules[0])']);
  });

  it('an unknown placeholder in the reason is rejected', () => {
    expect(errors(withLine('in {workload_name}', 'in {workload}'))).toEqual([
      'detections.yaml: KS-RT-004: reason: unknown placeholder {workload}',
    ]);
  });

  it('a missing when, and an invalid modifier condition, are reported', () => {
    const noWhen = errors(`version: 1\nrules:\n  - { id: KS-RT-001, version: 1, name: n, category: shell_execution, stage: execution, base_score: 1, applies_to: runtime, reason: r }`);
    expect(noWhen).toEqual(['detections.yaml: KS-RT-001: when: is required']);
    expect(errors(withLine('field: namespace_protected, op: eq, value: true', 'field: namespace_protected, op: eq, value: "yes"'))).toEqual([
      'detections.yaml: KS-RT-004: modifiers[0].when.value: must be a boolean (the type of "namespace_protected")',
    ]);
  });

  it('reports every problem in one load', () => {
    const text = withLine('base_score: 70', 'base_score: 101').replace('field: file_path', 'field: path');
    expect(errors(text)).toHaveLength(2);
  });

  it('rejects an oversized file, broken YAML and duplicate keys', () => {
    expect(errors(`version: 1\nrules: []\n# ${'x'.repeat(1_000_001)}`)[0]).toMatch(/maximum is 1000000 \(1 MB\)/);
    expect(errors('version: 1\nrules: [')[0]).toMatch(/^detections\.yaml: line \d+: /);
    expect(errors('version: 1\nversion: 1\nrules: []')[0]).toMatch(/unique/i);
  });

  it('rejects an unknown file version and more than 500 rules', () => {
    expect(errors('version: 2\nrules: []')[0]).toMatch(/^detections\.yaml: version: /);
    expect(errors(`version: 1\nrules: [${'{},'.repeat(501)}]`)[0]).toMatch(/at most 500 rules/);
  });

  it('rule_aliases can be used from a rule', () => {
    const text = `version: 1
rule_aliases:
  terminal_shell: ["Terminal shell in container"]
rules:
  - { id: KS-RT-001, version: 1, name: Shell, category: shell_execution, stage: execution, base_score: 40,
      applies_to: runtime, when: { rule_alias: terminal_shell }, reason: "shell {proc_name}" }
`;
    expect(load(text).ok).toBe(true);
    expect(errors(text.replace('rule_alias: terminal_shell', 'rule_alias: shells'))).toEqual([
      'detections.yaml: KS-RT-001: when.rule_alias: unknown alias "shells" (define it under rule_aliases)',
    ]);
  });
});

describe('loading suppressions', () => {
  const sup = (fields: Record<string, string>) => {
    const base: Record<string, string> = {
      id: 'SUP-001',
      rule_ids: '[KS-RT-004]',
      scope: '{ namespace: legacy, workload_name: old-cache }',
      reason: 'Pinned to latest until the Q1 migration',
      created_by: 'platform-team',
      created_at: '2026-11-27',
      expires_at: '2027-01-31',
      ...fields,
    };
    const lines = Object.entries(base)
      .filter(([, v]) => v !== '')
      .map(([k, v], i) => `${i === 0 ? '  - ' : '    '}${k}: ${v}`);
    return `suppressions:\n${lines.join('\n')}\n`;
  };

  it('loads a valid suppression', () => {
    const r = load(RULES, sup({}));
    expect(r.ok && r.ruleSet.suppressions.map((s) => s.id)).toEqual(['SUP-001']);
  });

  it('a missing or empty scope is rejected (no global suppressions)', () => {
    expect(errors(RULES, sup({ scope: '' }))[0]).toMatch(/^suppressions\.yaml: SUP-001: scope: /);
    expect(errors(RULES, sup({ scope: '{}' }))[0]).toMatch(/global suppressions are not allowed/);
  });

  it('an expiry more than 90 days after creation is rejected; exactly 90 is allowed', () => {
    expect(errors(RULES, sup({ expires_at: '2027-02-26' }))).toEqual([
      'suppressions.yaml: SUP-001: expires_at: is 91 days after created_at; the maximum is 90',
    ]);
    expect(load(RULES, sup({ expires_at: '2027-02-25' })).ok).toBe(true);
    expect(errors(RULES, sup({ expires_at: '2026-11-26' }))[0]).toMatch(/is before created_at/);
  });

  it('an expired suppression is ignored with a warning naming it', () => {
    const r = load(RULES, sup({ created_at: '2026-09-01', expires_at: '2026-10-01' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.ruleSet.suppressions).toEqual([]);
    expect(r.warnings).toEqual(['suppressions.yaml: suppression SUP-001 expired on 2026-10-01 and is ignored']);
  });

  it('a suppression for a rule that does not exist is rejected', () => {
    expect(errors(RULES, sup({ rule_ids: '[KS-RT-999]' }))).toEqual(['suppressions.yaml: SUP-001: rule_ids: unknown rule id KS-RT-999']);
  });

  it('an empty suppressions key is an empty list', () => {
    expect(load(RULES, 'suppressions:\n').ok).toBe(true);
  });
});

describe('RuleSetHolder and files', () => {
  it('keeps the last good rule set when a new load fails', () => {
    const holder = new RuleSetHolder();
    expect(holder.apply(load(RULES))).toBe(true);
    const good = holder.current;
    expect(holder.apply(load(withLine('field: file_path', 'field: nope')))).toBe(false);
    expect(holder.current).toBe(good);
  });

  it('reads files from disk, and reports a missing one', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ks-rules-'));
    const rules = path.join(dir, 'detections.yaml');
    const sups = path.join(dir, 'suppressions.yaml');
    await writeFile(rules, RULES);
    await writeFile(sups, NO_SUPPRESSIONS);
    expect((await loadRuleFiles({ rules, suppressions: sups }, NOW)).ok).toBe(true);

    const missing = await loadRuleFiles({ rules, suppressions: path.join(dir, 'nope.yaml') }, NOW);
    expect(missing.ok).toBe(false);
    expect(!missing.ok && formatIssue(missing.issues[0]!)).toMatch(/nope\.yaml: \(file\): cannot read/);

    await writeFile(rules, 'x'.repeat(1_000_001));
    const big = await loadRuleFiles({ rules, suppressions: sups }, NOW);
    expect(!big.ok && big.issues[0]!.message).toMatch(/maximum is 1000000/);
  });
});
