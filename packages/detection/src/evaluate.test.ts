import { describe, expect, it } from 'vitest';
import { evaluate, RuleEvaluationError } from './evaluate.js';
import { compileRuleSet, type RuleSet } from './load.js';

const RULES = `version: 1
rules:
  - id: KS-RT-004
    version: 2
    name: Sensitive credential file read
    category: sensitive_file_access
    stage: credential_access
    base_score: 70
    applies_to: runtime
    when: { field: file_path, op: in_glob, value: ["/etc/shadow", "/root/.ssh/**"] }
    modifiers:
      - { when: { field: namespace_protected, op: eq, value: true }, add: 10, label: protected namespace }
      - { when: { field: workload_privileged, op: eq, value: true }, add: 10, label: privileged workload }
    reason: "{proc_name} read {file_path} in {workload_name} ({namespace})."
  - id: KS-CFG-006
    version: 1
    name: Unpinned image
    category: config_violation
    stage: posture
    base_score: 15
    applies_to: k8s-watch
    when: { field: rule, op: eq, value: "K8S Config: Unpinned image" }
    reason: "{workload_name} runs an unpinned image {image}."
  - id: KS-RT-006
    version: 1
    name: Public destination
    category: suspicious_network
    stage: command_and_control
    base_score: 20
    applies_to: any
    when: { field: remote_ip, op: is_public_ip }
    reason: "connection to {remote_ip}"
`;
const SUPPRESSIONS = `suppressions:
  - id: SUP-001
    rule_ids: [KS-CFG-006]
    scope: { namespace: legacy, workload_name: old-cache }
    reason: "Pinned to latest until the Q1 migration"
    created_by: platform-team
    created_at: 2026-11-27
    expires_at: 2027-01-31
`;
const NOW = new Date('2026-11-27T12:00:00Z');
const opts = { now: NOW, protectedNamespaces: new Set(['payments', 'platform']) };

function ruleSet(): RuleSet {
  const r = compileRuleSet({
    rules: { name: 'r.yaml', text: RULES },
    suppressions: { name: 's.yaml', text: SUPPRESSIONS },
    now: NOW,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.ruleSet;
}

describe('evaluate', () => {
  it('produces a scored, explained detection with every modifier listed', () => {
    const [d, ...rest] = evaluate(
      ruleSet(),
      {
        origin: 'runtime',
        file_path: '/etc/shadow',
        proc_name: 'cat',
        namespace: 'payments',
        workload_name: 'payments',
        workload_privileged: true,
      },
      opts,
    );
    expect(rest).toEqual([]);
    expect(d).toEqual({
      rule_id: 'KS-RT-004',
      rule_version: 2,
      category: 'sensitive_file_access',
      stage: 'credential_access',
      technique: null,
      score_base: 70,
      score_final: 90,
      severity: 'critical',
      score_breakdown: [
        { label: 'base score', delta: 70 },
        { label: 'protected namespace', delta: 10 },
        { label: 'privileged workload', delta: 10 },
      ],
      reason: 'cat read /etc/shadow in payments (payments).',
      suppressed: false,
      suppression_id: null,
    });
  });

  it('applies_to keeps runtime rules off watcher events and the other way round; missing origin means runtime', () => {
    const rs = ruleSet();
    const shadow = { file_path: '/etc/shadow' };
    expect(evaluate(rs, { ...shadow, origin: 'k8s-watch' }, opts)).toEqual([]);
    expect(evaluate(rs, shadow, opts).map((d) => d.rule_id)).toEqual(['KS-RT-004']);
    const config = { rule: 'K8S Config: Unpinned image', workload_name: 'web' };
    expect(evaluate(rs, { ...config, origin: 'runtime' }, opts)).toEqual([]);
    expect(evaluate(rs, { ...config, origin: 'k8s-watch' }, opts).map((d) => d.rule_id)).toEqual(['KS-CFG-006']);
    // applies_to: any fires for both
    expect(evaluate(rs, { remote_ip: '8.8.8.8', origin: 'k8s-watch' }, opts).map((d) => d.rule_id)).toEqual(['KS-RT-006']);
  });

  it('several rules can fire on one event, and none on another', () => {
    const rs = ruleSet();
    expect(evaluate(rs, { file_path: '/root/.ssh/id_rsa', remote_ip: '203.0.113.9' }, opts).map((d) => d.rule_id)).toEqual([
      'KS-RT-004',
      'KS-RT-006',
    ]);
    expect(evaluate(rs, { proc_name: 'node', remote_ip: '10.0.0.4' }, opts)).toEqual([]);
  });

  it('a matching suppression marks the detection but keeps it', () => {
    const rs = ruleSet();
    const event = { origin: 'k8s-watch' as const, rule: 'K8S Config: Unpinned image', namespace: 'legacy', workload_name: 'old-cache' };
    const [d] = evaluate(rs, event, opts);
    expect(d).toMatchObject({ rule_id: 'KS-CFG-006', suppressed: true, suppression_id: 'SUP-001' });

    // The scope must match fully: same workload name in another namespace is not suppressed.
    expect(evaluate(rs, { ...event, namespace: 'batch' }, opts)[0]).toMatchObject({ suppressed: false, suppression_id: null });
    // Valid through its expiry day (UTC), not after; checked with the time passed in.
    expect(evaluate(rs, event, { ...opts, now: new Date('2027-01-31T23:59:59Z') })[0]?.suppressed).toBe(true);
    expect(evaluate(rs, event, { ...opts, now: new Date('2027-02-01T00:00:00Z') })[0]?.suppressed).toBe(false);
  });

  it('a rule that fails is reported with its id', () => {
    const rs = ruleSet();
    const broken: RuleSet = {
      ...rs,
      rules: [
        {
          ...rs.rules[0]!,
          match: () => {
            throw new Error('boom');
          },
        },
      ],
    };
    expect(() => evaluate(broken, { file_path: '/etc/shadow' }, opts)).toThrow(RuleEvaluationError);
    expect(() => evaluate(broken, { file_path: '/etc/shadow' }, opts)).toThrow(/rule KS-RT-004 failed: boom/);
  });
});
