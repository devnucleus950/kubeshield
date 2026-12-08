// The pure parts of isolation: selector matching, the two objects, JSON Patch paths and
// every reason a plan is refused.
import { REFUSALS } from '@kubeshield/shared';
import { describe, expect, it } from 'vitest';
import type { PodInfo, PolicyInfo } from './cluster.js';
import { isExpectedPolicy, isolatePlan, isolationPolicy, podRefusal, policyName, policyRefusal, QUARANTINE_LABEL, QUARANTINE_PATH, quarantinePatch, releasePatch } from './plan.js';
import { allowingPolicies, selects } from './policies.js';
import type { ResponseRow } from './types.js';

const ID = '0b6a4c1e-5d2f-4a39-9a77-1f0c2e8d9b11';
const request: ResponseRow = {
  id: ID, kind: 'isolate', undo_of: null, incident_id: '7d9f0d3a-1111-4222-8333-444455556666', target_namespace: 'payments',
  target_pod: 'payments-abc', target_uid: 'uid-1', status: 'planning', requested_by: 'a', decided_by: null, plan: null, inverse: null, claim: '',
};
const pod = (o: Partial<PodInfo> = {}): PodInfo => ({ uid: 'uid-1', phase: 'Running', hostNetwork: false, labels: { app: 'payments' }, ...o });
const policy = (o: Partial<PolicyInfo> = {}): PolicyInfo => ({ name: 'other', labels: {}, podSelector: {}, policyTypes: ['Ingress'], ingressRules: 1, egressRules: 0, ...o });

describe('selector matching', () => {
  const labels = { app: 'payments', tier: 'web' };

  it('the empty selector selects every pod, also one without labels', () => {
    expect(selects({}, labels)).toBe(true);
    expect(selects({}, {})).toBe(true);
    expect(selects({ matchLabels: {}, matchExpressions: [] }, {})).toBe(true);
  });

  it('matchLabels: every pair must be present and equal', () => {
    expect(selects({ matchLabels: { app: 'payments' } }, labels)).toBe(true);
    expect(selects({ matchLabels: { app: 'payments', tier: 'web' } }, labels)).toBe(true);
    expect(selects({ matchLabels: { app: 'payments', tier: 'db' } }, labels)).toBe(false);
    expect(selects({ matchLabels: { zone: 'a' } }, labels)).toBe(false);
    expect(selects({ matchLabels: { toString: 'x' } }, labels)).toBe(false);
  });

  const op = (operator: string, key: string, values?: string[]) => ({ matchExpressions: [{ key, operator, values }] });
  it.each([
    ['In', 'tier', ['web', 'api'], true],
    ['In', 'tier', ['db'], false],
    ['In', 'zone', ['a'], false],
    ['NotIn', 'tier', ['db'], true],
    ['NotIn', 'tier', ['web'], false],
    ['NotIn', 'zone', ['a'], true], // a pod without the key matches
    ['Exists', 'tier', undefined, true],
    ['Exists', 'zone', undefined, false],
    ['DoesNotExist', 'zone', undefined, true],
    ['DoesNotExist', 'tier', undefined, false],
    ['SomethingNew', 'tier', undefined, true], // unknown: assume it selects, so we refuse
  ])('%s on %s %j -> %s', (operator, key, values, expected) => {
    expect(selects(op(operator, key, values), labels)).toBe(expected);
  });

  it('matchLabels and matchExpressions are combined with AND', () => {
    expect(selects({ matchLabels: { app: 'payments' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['db'] }] }, labels)).toBe(false);
  });
});

describe('other policies (partial isolation)', () => {
  const after = { app: 'payments', [QUARANTINE_LABEL]: ID };

  it('only policies that select the pod AND allow something count', () => {
    expect(allowingPolicies([policy({ name: 'b' }), policy({ name: 'a', ingressRules: 0, egressRules: 2 })], after, 'own')).toEqual(['a', 'b']);
    expect(allowingPolicies([policy({ ingressRules: 0, egressRules: 0 })], after, 'own')).toEqual([]); // another deny-all
    expect(allowingPolicies([policy({ podSelector: { matchLabels: { app: 'other' } } })], after, 'own')).toEqual([]);
    expect(allowingPolicies([policy({ name: 'own' })], after, 'own')).toEqual([]);
  });

  it('judged on the labels the pod will have once isolated', () => {
    const skipsQuarantined = policy({ podSelector: { matchExpressions: [{ key: QUARANTINE_LABEL, operator: 'DoesNotExist' }] } });
    const targetsQuarantined = policy({ podSelector: { matchExpressions: [{ key: QUARANTINE_LABEL, operator: 'Exists' }] } });
    expect(policyRefusal(pod(), [skipsQuarantined], ID)).toBeNull();
    expect(policyRefusal(pod(), [targetsQuarantined], ID)).toMatchObject({ code: 'partial_isolation' });
  });

  it('names the policy in the refusal', () => {
    expect(policyRefusal(pod(), [policy({ name: 'allow-web' })], ID)).toEqual({ code: 'partial_isolation', message: `${REFUSALS.partial_isolation}: policy allow-web` });
  });
});

describe('every reason a pod cannot be isolated', () => {
  it.each([
    ['pod_not_found', null],
    ['pod_replaced', pod({ uid: 'uid-2' })],
    ['pod_finished', pod({ phase: 'Succeeded' })],
    ['pod_finished', pod({ phase: 'Failed' })],
    ['host_network', pod({ hostNetwork: true })],
    ['already_isolated', pod({ labels: { [QUARANTINE_LABEL]: 'someone-else' } })],
    ['already_isolated', pod({ labels: { [QUARANTINE_LABEL]: '' } })],
  ] as const)('%s', (code, p) => {
    expect(podRefusal(p, 'uid-1')).toEqual({ code, message: REFUSALS[code] });
  });

  it('a running or pending pod with the same UID passes; without a known UID any is accepted', () => {
    expect(podRefusal(pod(), 'uid-1')).toBeNull();
    expect(podRefusal(pod({ phase: 'Pending', labels: null }), 'uid-1')).toBeNull();
    expect(podRefusal(pod({ uid: 'whatever' }), null)).toBeNull();
  });
});

describe('the two objects', () => {
  it('the NetworkPolicy is exactly the one of section 9', () => {
    expect(isolationPolicy(request)).toEqual({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: {
        name: `ks-isolate-${ID}`,
        namespace: 'payments',
        labels: { 'app.kubernetes.io/managed-by': 'kubeshield', 'kubeshield.io/request': ID },
        annotations: { 'kubeshield.io/incident': request.incident_id },
      },
      spec: { podSelector: { matchLabels: { 'kubeshield.io/quarantine': ID } }, policyTypes: ['Ingress', 'Egress'] },
    });
  });

  it('JSON Patch: the "/" of the label key is written ~1, and the UID is tested first', () => {
    expect(QUARANTINE_PATH).toBe('/metadata/labels/kubeshield.io~1quarantine');
    expect(quarantinePatch('uid-1', ID, true)).toEqual([
      { op: 'test', path: '/metadata/uid', value: 'uid-1' },
      { op: 'add', path: '/metadata/labels/kubeshield.io~1quarantine', value: ID },
    ]);
  });

  it('a pod with no labels gets the labels object first', () => {
    expect(quarantinePatch('uid-1', ID, false)[1]).toEqual({ op: 'add', path: '/metadata/labels', value: {} });
    expect(quarantinePatch('uid-1', ID, false)).toHaveLength(3);
  });

  it('release: only the quarantine label, and only while it still names this isolation', () => {
    expect(releasePatch('uid-1', ID)).toEqual([
      { op: 'test', path: '/metadata/uid', value: 'uid-1' },
      { op: 'test', path: QUARANTINE_PATH, value: ID },
      { op: 'remove', path: QUARANTINE_PATH },
    ]);
  });

  it('an existing policy counts as ours only with exactly the expected spec and labels', () => {
    const expected = isolationPolicy(request);
    const ours: PolicyInfo = { name: policyName(ID), labels: { ...expected.metadata.labels }, podSelector: expected.spec.podSelector, policyTypes: ['Egress', 'Ingress'], ingressRules: 0, egressRules: 0 };
    expect(isExpectedPolicy(ours, expected)).toBe(true);
    for (const change of [{ ingressRules: 1 }, { egressRules: 1 }, { policyTypes: ['Ingress'] }, { podSelector: {} }, { podSelector: { matchLabels: { [QUARANTINE_LABEL]: 'x' } } }, { labels: {} }]) {
      expect(isExpectedPolicy({ ...ours, ...change }, expected), JSON.stringify(change)).toBe(false);
    }
  });

  it('the readable plan carries both objects and never the reason text', () => {
    const plan = isolatePlan(request, 'uid-1', true);
    expect(plan.objects.map((o) => o.body)).toEqual([isolationPolicy(request), quarantinePatch('uid-1', ID, true)]);
    expect(plan.steps.join(' ')).toContain(`Add the label kubeshield.io/quarantine=${ID}`);
    // The approver is told what isolation does NOT do.
    expect(plan.steps.join(' ')).toContain('A connection that is already open, such as a reverse shell, may keep working');
    expect(plan.summary).toContain('Block new network connections');
  });
});
