// Against kind, with the responder's own identity: the plan and dry run are stored and
// nothing is created; the selector matcher agrees with the API server.
import { readFileSync } from 'node:fs';
import { responseFixture, type ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { selects } from '../src/policies.js';
import { QUARANTINE_LABEL } from '../src/plan.js';
import { closeLeftovers } from '../src/testloop.js';
import { createPod, KUBECONFIG, kubectl, NS, podLabels, policyNames, realResponder, testName, tryKubectl } from './support.js';

let f: ResponseFixture;
let analyst: string;
const pod = testName('plan');
const bare = testName('nolabels');
let uid = '';
let bareUid = '';

beforeAll(async () => {
  f = responseFixture();
  analyst = await f.user('analyst', 'analyst');
  await closeLeftovers(f);
  uid = createPod(pod, { app: pod, tier: 'web' });
  bareUid = createPod(bare, {});
});
afterAll(async () => {
  kubectl(['-n', NS, 'delete', 'pod', pod, bare, '--ignore-not-found', '--grace-period=1']);
  kubectl(['-n', NS, 'delete', 'networkpolicy', 'ks-test-allow', '--ignore-not-found']);
  await f.cleanup();
});

describe('planning an isolation on the real cluster', () => {
  it('stores the dry-run verdicts of both calls and creates nothing', async () => {
    const before = { labels: podLabels(pod), policies: policyNames() };
    const id = await f.insert({ by: analyst, pod, uid });
    await realResponder(f).loop.tick();
    const row = await f.row(id);
    expect(row.plan_error).toBeNull();
    expect(row.status).toBe('awaiting_approval');
    expect(row.dry_run).toMatchObject({ passed: true, calls: [{ verb: 'create', ok: true }, { verb: 'patch', ok: true }] });
    expect({ labels: podLabels(pod), policies: policyNames() }).toEqual(before);
  });

  it('a pod with no labels at all passes its dry run (labels object added first)', async () => {
    const id = await f.insert({ by: analyst, pod: bare, uid: bareUid });
    await realResponder(f).loop.tick();
    const row = await f.row(id);
    expect(row.status).toBe('awaiting_approval');
    expect(row.plan.objects[1].body[1]).toEqual({ op: 'add', path: '/metadata/labels', value: {} });
    expect(podLabels(bare)).toEqual({});
  });

  it('another policy that allows traffic: partial_isolation naming it (drill 8)', async () => {
    kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name: 'ks-test-allow', namespace: NS }, spec: { podSelector: { matchLabels: { app: pod } }, ingress: [{}] } }));
    await closeLeftovers(f);
    const id = await f.insert({ by: analyst, pod, uid });
    await realResponder(f).loop.tick();
    expect((await f.row(id)).plan_error).toEqual({ code: 'partial_isolation', message: expect.stringContaining('policy ks-test-allow') });
    kubectl(['-n', NS, 'delete', 'networkpolicy', 'ks-test-allow']);
  });

  it('the matcher agrees with the API server\'s own label selection', () => {
    const labels = podLabels(pod);
    const cases = [
      ['tier in (web,api)', { key: 'tier', operator: 'In', values: ['web', 'api'] }],
      ['tier in (db)', { key: 'tier', operator: 'In', values: ['db'] }],
      ['tier notin (db)', { key: 'tier', operator: 'NotIn', values: ['db'] }],
      ['zone notin (a)', { key: 'zone', operator: 'NotIn', values: ['a'] }],
      ['tier notin (web)', { key: 'tier', operator: 'NotIn', values: ['web'] }],
      ['tier', { key: 'tier', operator: 'Exists' }],
      ['zone', { key: 'zone', operator: 'Exists' }],
      ['!zone', { key: 'zone', operator: 'DoesNotExist' }],
      ['!tier', { key: 'tier', operator: 'DoesNotExist' }],
      [`!${QUARANTINE_LABEL}`, { key: QUARANTINE_LABEL, operator: 'DoesNotExist' }],
    ] as const;
    for (const [text, expression] of cases) {
      const listed = kubectl(['-n', NS, 'get', 'pods', '-l', text, '-o', 'jsonpath={.items[*].metadata.name}']).split(' ');
      expect(selects({ matchExpressions: [expression as never] }, labels), text).toBe(listed.includes(pod));
    }
  });
});

describe('the responder\'s identity on the real cluster', () => {
  it('is Forbidden to delete a pod (drill 7, second half)', () => {
    const token = /token: (\S+)/.exec(readFileSync(KUBECONFIG, 'utf8'))![1]!;
    expect(token.length).toBeGreaterThan(100);
    const r = tryKubectl(['--kubeconfig', KUBECONFIG, '--context', 'kubeshield-responder@kubeshield', '-n', NS, 'delete', 'pod', pod]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Forbidden');
  });
});
