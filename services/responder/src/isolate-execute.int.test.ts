// Carrying out and undoing an isolation through the real loop and database, with a fake
// cluster that can be broken in precise ways.
import { randomUUID } from 'node:crypto';
import { responseFixture, type ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { policyName, QUARANTINE_LABEL } from './plan.js';
import { closeLeftovers, testResponder } from './testloop.js';
import { FakeCluster } from './testing.js';

let f: ResponseFixture;
let analyst: string;
let adminUser: string;
beforeAll(async () => {
  f = responseFixture();
  analyst = await f.user('analyst', 'analyst');
  adminUser = await f.user('admin', 'admin');
});
beforeEach(() => closeLeftovers(f));
afterAll(() => f.cleanup());

const crash = (): never => {
  throw new Error('simulated crash');
};

/** A planned and approved isolation of a fresh pod. */
async function approved(o: { execute?: boolean; labels?: Record<string, string> | null } = {}) {
  const cluster = new FakeCluster();
  const pod = `pod-${randomUUID().slice(0, 8)}`;
  const live = cluster.addPod('payments', pod, o.labels === undefined ? {} : { labels: o.labels });
  const before = structuredClone(live.labels);
  const incidentId = randomUUID();
  const id = await f.insert({ by: analyst, pod, uid: live.uid, incidentId });
  const r = testResponder(f, { cluster, execute: o.execute ?? true });
  await r.loop.tick();
  await f.approve(id, adminUser);
  const key = `payments/${pod}`;
  const name = `payments/${policyName(id)}`;
  return { id, pod, uid: live.uid, incidentId, cluster, before, key, name, loop: r.loop, lines: r.lines };
}
type Case = Awaited<ReturnType<typeof approved>>;

const row = (id: string) => f.row(id);
const labels = (c: Case) => c.cluster.pods.get(c.key)!.labels;
const resume = (c: Case, o: { execute?: boolean } = {}) => testResponder(f, { cluster: c.cluster, execute: o.execute ?? true, limits: { staleSeconds: 0 } }).loop.tick();
/** Runs up to just after the policy is created, then "crashes". */
async function crashAfterPolicy(c: Case) {
  await testResponder(f, { cluster: c.cluster, crashAfter: 'policy', crash }).loop.tick();
  expect((await row(c.id)).status).toBe('executing');
  expect(c.cluster.policies.has(c.name)).toBe(true);
  expect(labels(c)).toEqual(c.before);
}

async function requestUndo(c: Case) {
  const undoId = await f.insert({ by: analyst, kind: 'undo', undoOf: c.id, pod: c.pod, uid: c.uid, incidentId: c.incidentId });
  await testResponder(f, { cluster: c.cluster }).loop.tick();
  return undoId;
}

describe('isolate', () => {
  it('re-checks, creates the policy, then adds the label, and stores the inverse', async () => {
    const c = await approved();
    await c.loop.tick();
    const done = await row(c.id);
    expect(done.status).toBe('done');
    expect(c.cluster.writes()).toEqual([`createPolicy ${c.name}`, `patchPod ${c.key}`]);
    expect(labels(c)).toEqual({ ...c.before, [QUARANTINE_LABEL]: c.id });
    expect(done.inverse).toEqual({ pod_uid: c.uid, label: { key: QUARANTINE_LABEL, value: c.id }, policy_name: policyName(c.id) });
    expect(done.result.calls.filter((x: { dry_run: boolean; verb: string }) => !x.dry_run && ['create', 'patch'].includes(x.verb))).toHaveLength(2);
    const calls = (await f.trail(c.id)).filter((a) => a.event === 'k8s_call');
    expect(calls.map((a) => `${a.detail.verb}${a.detail.dry_run ? ' dry' : ''}`)).toEqual([
      'get', 'list', 'create dry', 'patch dry', // planning
      'get', 'list', 'create dry', 'patch dry', 'create', 'patch', // execution
    ]);
  });

  it('a pod with no labels', async () => {
    const c = await approved({ labels: null });
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('done');
    expect(labels(c)).toEqual({ [QUARANTINE_LABEL]: c.id });
  });

  it('RESPONSE_EXECUTE off: every check runs, nothing is written, ends simulated (drill 6)', async () => {
    const c = await approved({ execute: false });
    await c.loop.tick();
    const r = await row(c.id);
    expect(r.status).toBe('simulated');
    expect(r.result.would_have).toHaveLength(2);
    expect(r.result.dry_run.passed).toBe(true);
    expect(r.inverse).toBeNull();
    expect(c.cluster.writes()).toEqual([]);
    expect(labels(c)).toEqual(c.before);
  });
});

describe('check again right before acting (rule 7)', () => {
  const failsWith = async (code: string, change: (c: Case) => void | Promise<unknown>) => {
    const c = await approved();
    await change(c);
    await c.loop.tick();
    const r = await row(c.id);
    expect(r.status).toBe('failed');
    expect(r.result.code).toBe(code);
    expect(c.cluster.writes()).toEqual([]);
    return r;
  };

  it('pod replaced under the same name (drill 5)', () => failsWith('pod_replaced', (c) => void c.cluster.addPod('payments', c.pod)));
  it('pod gone (drill 5, Deployment case)', () => failsWith('pod_not_found', (c) => void c.cluster.pods.delete(c.key)));
  it('a new policy now allows traffic', () => failsWith('partial_isolation', (c) => c.cluster.addPolicy('payments', 'late-allow', { ingressRules: 1 })));
  it('someone else isolated it meanwhile', () => failsWith('already_isolated', (c) => void (c.cluster.pods.get(c.key)!.labels = { [QUARANTINE_LABEL]: 'other' })));
  it('the dry run is now refused', () => failsWith('dry_run_refused', (c) => void c.cluster.failures.push({ method: 'createPolicy', status: 403, real: false })));
  it('the approver was demoted', async () => {
    const temp = await f.user('temp', 'admin');
    const cluster = new FakeCluster();
    const pod = `pod-${randomUUID().slice(0, 8)}`;
    const id = await f.insert({ by: analyst, pod, uid: cluster.addPod('payments', pod).uid });
    const r = testResponder(f, { cluster });
    await r.loop.tick();
    await f.approve(id, temp);
    await f.admin.query(`UPDATE users SET role = 'analyst' WHERE id = $1`, [temp]);
    await r.loop.tick();
    expect((await row(id)).result.code).toBe('approver_not_valid');
    expect(cluster.writes()).toEqual([]);
  });
  it('the cluster cannot be reached: failed, nothing changed', () => failsWith('cluster_unreachable', (c) => void c.cluster.failures.push({ method: 'getPod', status: null })));
});

describe('a failure leaves the cluster as it was (rule 9)', () => {
  it('the patch is refused: the policy just created is deleted again', async () => {
    const c = await approved();
    c.cluster.failures.push({ method: 'patchPod', status: 422, message: 'forced patch failure', real: true });
    await c.loop.tick();
    const r = await row(c.id);
    expect(r.status).toBe('failed');
    expect(r.result).toMatchObject({ code: 'patch_failed', message: expect.stringContaining('forced patch failure') });
    expect(c.cluster.policies.size).toBe(0);
    expect(labels(c)).toEqual(c.before);
    expect(c.cluster.writes()).toEqual([`createPolicy ${c.name}`, `patchPod ${c.key}`, `deletePolicy ${c.name}`]);
    expect((await f.trail(c.id)).some((a) => a.detail.verb === 'delete' && !a.detail.dry_run)).toBe(true);
  });

  it('a 5xx is retried once, a 4xx is not', async () => {
    const c = await approved();
    c.cluster.failures.push({ method: 'patchPod', status: 500, real: true, times: 1 });
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('done');
    expect(c.cluster.writes().filter((w) => w.startsWith('patchPod'))).toHaveLength(2);
  });

  it('the patch happened but its answer was lost: done, not rolled back', async () => {
    const c = await approved();
    c.cluster.failures.push({ method: 'patchPod', status: null, applied: true, real: true });
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('done');
    expect(c.cluster.policies.has(c.name)).toBe(true);
  });

  it('a policy with our name but another content is refused and left alone', async () => {
    const c = await approved();
    c.cluster.addPolicy('payments', policyName(c.id), { ingressRules: 1, podSelector: { matchLabels: { app: 'x' } } });
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('failed');
    expect(c.cluster.policies.get(c.name)!.ingressRules).toBe(1);
    expect(labels(c)).toEqual(c.before);
  });

  it('when the state cannot be seen there is no verdict: it stays executing and is finished later', async () => {
    const c = await approved();
    // The patch goes unanswered, and so does looking at the pod afterwards.
    c.cluster.failures.push({ method: 'patchPod', status: null, real: true, times: 2 });
    const realGet = c.cluster.getPod.bind(c.cluster);
    let patched = false;
    c.cluster.getPod = async (ns, name) => {
      if (patched) throw Object.assign(new (await import('./cluster.js')).ClusterError(null, 'unreachable'));
      return realGet(ns, name);
    };
    const realPatch = c.cluster.patchPod.bind(c.cluster);
    c.cluster.patchPod = async (ns, name, ops, o) => {
      if (!o.dryRun) patched = true;
      return realPatch(ns, name, ops, o);
    };
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('executing');
    c.cluster.getPod = realGet;
    c.cluster.patchPod = realPatch;
    await resume(c);
    expect((await row(c.id)).status).toBe('done');
    expect(c.cluster.policies.size).toBe(1);
  });
});

describe('safe to repeat: resuming after a crash (rule 8, drill 10)', () => {
  it('crash after the policy: ends done with exactly one policy and one label', async () => {
    const c = await approved();
    await crashAfterPolicy(c);
    await resume(c);
    const r = await row(c.id);
    expect(r.status).toBe('done');
    expect(r.result.resumed).toBe(true);
    expect(c.cluster.policies.size).toBe(1);
    expect(labels(c)).toEqual({ ...c.before, [QUARANTINE_LABEL]: c.id });
    expect((await f.trail(c.id)).map((a) => a.event).filter((e) => e !== 'k8s_call')).toEqual(['requested', 'planned', 'approved', 'executing', 'done']);
  });

  /** Both writes happened, then the crash: only the database does not know. */
  async function crashAfterLabel() {
    const c = await approved();
    await crashAfterPolicy(c);
    c.cluster.pods.get(c.key)!.labels = { ...c.before, [QUARANTINE_LABEL]: c.id };
    c.cluster.log.length = 0;
    return c;
  }

  it('crash after the label: done, with no further write, even if the switch is now off or the approver gone', async () => {
    const c = await crashAfterLabel();
    await resume(c, { execute: false });
    expect((await row(c.id)).status).toBe('done');
    expect(c.cluster.writes()).toEqual([]);
  });

  it('crash after the label, then the policy was altered: label removed, failed, the altered policy kept', async () => {
    const c = await crashAfterLabel();
    c.cluster.policies.get(c.name)!.ingressRules = 1;
    await resume(c);
    expect((await row(c.id)).result.code).toBe('policy_conflict');
    expect((await row(c.id)).status).toBe('failed');
    expect(labels(c)).toEqual(c.before);
    expect(c.cluster.policies.has(c.name)).toBe(true);
  });

  it('crash after the label, but the pod now has another UID: never done', async () => {
    const c = await crashAfterLabel();
    c.cluster.pods.get(c.key)!.uid = randomUUID();
    await resume(c);
    expect((await row(c.id)).result.code).toBe('pod_replaced');
    expect(labels(c)).toEqual(c.before);
    expect(c.cluster.policies.size).toBe(0);
  });

  it('something wrong AND the switch off: no verdict, nothing touched', async () => {
    const c = await crashAfterLabel();
    c.cluster.policies.delete(c.name);
    await resume(c, { execute: false });
    expect((await row(c.id)).status).toBe('executing');
    expect(c.cluster.writes()).toEqual([]);
  });

  it('the namespace was taken off the allowlist meanwhile: no call, no verdict', async () => {
    const c = await crashAfterLabel();
    c.cluster.log.length = 0;
    await testResponder(f, { cluster: c.cluster, namespaces: ['batch'], limits: { staleSeconds: 0 } }).loop.tick();
    expect((await row(c.id)).status).toBe('executing');
    expect(c.cluster.log).toEqual([]);
  });

  it('crash after the policy, then the pod was deleted: failed and the leftover policy removed', async () => {
    const c = await approved();
    await crashAfterPolicy(c);
    c.cluster.pods.delete(c.key);
    await resume(c);
    expect((await row(c.id)).result.code).toBe('pod_not_found');
    expect(c.cluster.policies.size).toBe(0);
  });
});

describe('undo', () => {
  async function isolated() {
    const c = await approved();
    await c.loop.tick();
    expect((await row(c.id)).status).toBe('done');
    c.cluster.log.length = 0;
    return c;
  }
  async function runUndo(c: Case, o: { execute?: boolean } = {}) {
    const undoId = await requestUndo(c);
    await f.approve(undoId, adminUser);
    await testResponder(f, { cluster: c.cluster, execute: o.execute ?? true }).loop.tick();
    return row(undoId);
  }

  it('removes the label first, then the policy; the cluster is as before', async () => {
    const c = await isolated();
    const r = await runUndo(c);
    expect(r.status).toBe('done');
    expect(c.cluster.writes()).toEqual([`patchPod ${c.key}`, `deletePolicy ${c.name}`]);
    expect(labels(c)).toEqual(c.before);
    expect(c.cluster.policies.size).toBe(0);
    expect(r.plan.steps.at(-2)).toContain('Remove the label');
  });

  it('planning an undo writes nothing', async () => {
    const c = await isolated();
    const undoId = await requestUndo(c);
    expect((await row(undoId)).status).toBe('awaiting_approval');
    expect((await row(undoId)).dry_run.calls.map((x: { verb: string }) => x.verb)).toEqual(['patch', 'delete']);
    expect(c.cluster.writes()).toEqual([]);
  });

  it('switch off: simulated, still isolated, and another undo may be asked for', async () => {
    const c = await isolated();
    expect((await runUndo(c, { execute: false })).status).toBe('simulated');
    expect(c.cluster.writes()).toEqual([]);
    expect(labels(c)![QUARANTINE_LABEL]).toBe(c.id);
    expect((await runUndo(c)).status).toBe('done');
  });

  it('the pod is gone or replaced: says so and only deletes the policy', async () => {
    for (const change of ['gone', 'replaced']) {
      const c = await isolated();
      if (change === 'gone') c.cluster.pods.delete(c.key);
      else c.cluster.addPod('payments', c.pod);
      const r = await runUndo(c);
      expect(r.status, change).toBe('done');
      expect(r.plan.steps[0]).toMatch(change === 'gone' ? /no longer exists/ : /replaced/);
      expect(c.cluster.writes()).toEqual([`deletePolicy ${c.name}`]);
    }
  });

  it('already undone by hand (label removed, policy deleted): done without writing', async () => {
    const c = await isolated();
    c.cluster.pods.get(c.key)!.labels = structuredClone(c.before);
    c.cluster.policies.delete(c.name);
    const r = await runUndo(c);
    expect(r.status).toBe('done');
    expect(c.cluster.writes()).toEqual([]);
  });

  it('the delete is refused after the label is gone: failed and says so; a second undo finishes', async () => {
    const c = await isolated();
    const undoId = await requestUndo(c);
    await f.approve(undoId, adminUser);
    c.cluster.failures.push({ method: 'deletePolicy', status: 403, message: 'no', real: true, times: 1 });
    await testResponder(f, { cluster: c.cluster }).loop.tick();
    expect((await row(undoId)).result).toMatchObject({ code: 'delete_failed', message: expect.stringContaining('no longer isolated') });
    expect(labels(c)).toEqual(c.before);
    expect((await runUndo(c)).status).toBe('done');
    expect(c.cluster.policies.size).toBe(0);
  });

  it('resumed after the label was already removed: finishes by deleting the policy', async () => {
    const c = await isolated();
    const undoId = await requestUndo(c);
    await f.approve(undoId, adminUser);
    c.cluster.failures.push({ method: 'deletePolicy', status: null, real: true, times: 2 });
    await testResponder(f, { cluster: c.cluster }).loop.tick();
    expect((await row(undoId)).status).toBe('executing');
    await resume(c);
    expect((await row(undoId)).status).toBe('done');
    expect(c.cluster.policies.size).toBe(0);
  });
});
