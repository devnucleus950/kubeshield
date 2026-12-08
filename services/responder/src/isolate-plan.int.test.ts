// Planning an isolation through the real loop and database, with a fake cluster: the plan
// and dry run are stored, every call is in the audit, nothing is ever written.
import { REFUSALS } from '@kubeshield/shared';
import { asActor, responseFixture, type ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QUARANTINE_LABEL } from './plan.js';
import { closeLeftovers, testResponder } from './testloop.js';
import { FakeCluster } from './testing.js';

let f: ResponseFixture;
let analyst: string;
beforeAll(async () => {
  f = responseFixture();
  analyst = await f.user('analyst', 'analyst');
});
beforeEach(() => closeLeftovers(f));
afterAll(() => f.cleanup());

async function plan(setup: (c: FakeCluster, pod: string) => void, o: { namespace?: string; uid?: string; noPod?: boolean } = {}) {
  const cluster = new FakeCluster();
  const pod = `pod-${randomUUID().slice(0, 8)}`;
  const namespace = o.namespace ?? 'payments';
  const live = o.noPod ? null : cluster.addPod(namespace, pod);
  setup(cluster, pod);
  const id = await f.insert({ by: analyst, pod, namespace, uid: o.uid ?? live?.uid ?? randomUUID() });
  const r = testResponder(f, { cluster });
  await r.loop.tick();
  return { id, pod, cluster, row: await f.row(id), trail: await f.trail(id), live };
}

describe('a good plan', () => {
  it('stores the plan and both dry-run verdicts, and writes nothing', async () => {
    const r = await plan(() => {});
    expect(r.row.status).toBe('awaiting_approval');
    expect(r.row.dry_run.passed).toBe(true);
    expect(r.row.dry_run.calls.map((c: { verb: string; resource: string; ok: boolean; status: number }) => [c.verb, c.resource, c.ok, c.status])).toEqual([
      ['create', 'networkpolicies', true, 201],
      ['patch', 'pods', true, 200],
    ]);
    expect(r.row.plan.objects).toHaveLength(2);
    expect(r.row.target_uid).toBe(r.live!.uid);
    expect(r.cluster.writes()).toEqual([]);
    expect(r.cluster.policies.size).toBe(0);
    const calls = r.trail.filter((a) => a.event === 'k8s_call').map((a) => [a.detail.verb, a.detail.resource, a.detail.dry_run, a.detail.status]);
    expect(calls).toEqual([
      ['get', 'pods', false, 200],
      ['list', 'networkpolicies', false, 200],
      ['create', 'networkpolicies', true, 201],
      ['patch', 'pods', true, 200],
    ]);
  });
});

describe('each invalid reason', () => {
  const expectInvalid = (r: Awaited<ReturnType<typeof plan>>, code: keyof typeof REFUSALS) => {
    expect(r.row.status).toBe('invalid');
    expect(r.row.plan_error.code).toBe(code);
    expect(r.row.plan_error.message.startsWith(REFUSALS[code])).toBe(true);
    expect(r.row.plan).toBeNull();
    expect(r.cluster.writes()).toEqual([]);
    expect(r.trail.at(-1)).toMatchObject({ event: 'invalid', detail: { code } });
  };

  it('namespace_not_allowed, with no cluster call at all (drill 9)', async () => {
    const r = await plan(() => {}, { namespace: 'kube-system' });
    expectInvalid(r, 'namespace_not_allowed');
    expect(r.cluster.log).toEqual([]);
    expect(r.trail.filter((a) => a.event === 'k8s_call')).toEqual([]);
  });
  it('pod_not_found', async () => expectInvalid(await plan(() => {}, { noPod: true }), 'pod_not_found'));
  it('pod_replaced', async () => expectInvalid(await plan(() => {}, { uid: randomUUID() }), 'pod_replaced'));
  it('pod_finished', async () => expectInvalid(await plan((c, p) => c.addPod('payments', p, { uid: 'u1', phase: 'Failed' }), { uid: 'u1' }), 'pod_finished'));
  it('host_network', async () => expectInvalid(await plan((c, p) => c.addPod('payments', p, { uid: 'u1', hostNetwork: true }), { uid: 'u1' }), 'host_network'));
  it('already_isolated', async () => expectInvalid(await plan((c, p) => c.addPod('payments', p, { uid: 'u1', labels: { [QUARANTINE_LABEL]: 'x' } }), { uid: 'u1' }), 'already_isolated'));
  it('partial_isolation names the policy', async () => {
    const r = await plan((c) => c.addPolicy('payments', 'allow-from-web', { ingressRules: 1 }));
    expectInvalid(r, 'partial_isolation');
    expect(r.row.plan_error.message).toContain('allow-from-web');
  });
  it('dry_run_refused shows the cluster\'s message and keeps the verdicts', async () => {
    const r = await plan((c) => c.failures.push({ method: 'patchPod', status: 403, message: 'pods is forbidden: nope', real: false }));
    expectInvalid(r, 'dry_run_refused');
    expect(r.row.plan_error.message).toContain('pods is forbidden: nope');
    expect(r.row.dry_run).toMatchObject({ passed: false, calls: [{ ok: true }, { ok: false, status: 403 }] });
  });
});

describe('when the cluster cannot be asked', () => {
  it.each([null, 500, 503, 401])('status %s: stays in planning, to be tried again', async (status) => {
    const r = await plan((c) => c.failures.push({ method: 'getPod', status }));
    expect(r.row.status).toBe('planning');
    expect(r.row.claimed_at).toBeNull();
    // a 5xx or no answer is retried once, a 4xx is not
    expect(r.cluster.log.filter((l) => l.startsWith('getPod'))).toHaveLength(status === 401 ? 1 : 2);
  });

  it('one failure followed by success goes through', async () => {
    const r = await plan((c) => c.failures.push({ method: 'listPolicies', status: 503, times: 1 }));
    expect(r.row.status).toBe('awaiting_approval');
    expect(r.trail.filter((a) => a.event === 'k8s_call' && a.detail.verb === 'list').map((a) => a.detail.status)).toEqual([503, 200]);
  });

  it('cancelled while being planned: stops calling, and it is not an error', async () => {
    const cluster = new FakeCluster();
    const pod = `pod-${randomUUID().slice(0, 8)}`;
    const id = await f.insert({ by: analyst, pod, uid: cluster.addPod('payments', pod).uid });
    const realGet = cluster.getPod.bind(cluster);
    cluster.getPod = async (ns, name) => {
      await asActor(f.web, analyst, (c) => c.query(`UPDATE response_requests SET status = 'cancelled' WHERE id = $1`, [id]));
      return realGet(ns, name);
    };
    const r = testResponder(f, { cluster });
    await r.loop.tick();
    expect((await f.row(id)).status).toBe('cancelled');
    expect(cluster.log.filter((l) => l.startsWith('createPolicy'))).toEqual([]);
    // The call that was in flight when it was cancelled is still on record.
    expect((await f.trail(id)).map((a) => a.event)).toEqual(['requested', 'cancelled', 'k8s_call']);
    expect(r.lines.join('')).toContain('moved on while it was being processed');
    expect(r.lines.map((l) => JSON.parse(l).level).filter((n) => n >= 50)).toEqual([]);
  });

  it('without a verified identity isolations wait; nothing is called', async () => {
    const id = await f.insert({ by: analyst });
    await testResponder(f, { cluster: null }).loop.tick();
    expect((await f.row(id)).status).toBe('planning');
  });
});
