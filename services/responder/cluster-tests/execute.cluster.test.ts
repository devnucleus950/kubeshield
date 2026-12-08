// The only code that changes the cluster, on the real cluster with the responder's own
// identity: isolate and undo with traffic proof, resume after a crash, and a patch the API
// server refuses.
import { responseFixture, type ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Cluster } from '../src/cluster.js';
import { ResponderDb } from '../src/db.js';
import { policyName, QUARANTINE_LABEL } from '../src/plan.js';
import { ResponderLoop } from '../src/loop.js';
import { closeLeftovers } from '../src/testloop.js';
import { capturingLogger } from '../src/testing.js';
import { IMAGE, kubectl, NS, podLabels, policyNames, realResponder, testName, tryKubectl } from './support.js';

let f: ResponseFixture;
let analyst: string;
let adminUser: string;
const target = testName('target');
const probe = testName('probe');
let uid = '';
let ip = '';

const pod = (name: string, command: string[]) =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace: NS, labels: { app: name } },
    spec: { automountServiceAccountToken: false, terminationGracePeriodSeconds: 1, containers: [{ name: 'main', image: IMAGE, command }] },
  });

beforeAll(async () => {
  f = responseFixture();
  analyst = await f.user('analyst', 'analyst');
  adminUser = await f.user('admin', 'admin');
  kubectl(['apply', '-f', '-'], pod(target, ['sh', '-c', 'mkdir -p /tmp/www && echo ok > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www']));
  kubectl(['apply', '-f', '-'], pod(probe, ['sleep', '900']));
  kubectl(['-n', NS, 'wait', '--for=condition=Ready', `pod/${target}`, `pod/${probe}`, '--timeout=90s']);
  uid = kubectl(['-n', NS, 'get', 'pod', target, '-o', 'jsonpath={.metadata.uid}']);
  ip = kubectl(['-n', NS, 'get', 'pod', target, '-o', 'jsonpath={.status.podIP}']);
});
beforeEach(() => closeLeftovers(f));
afterAll(async () => {
  kubectl(['-n', NS, 'delete', 'pod', target, probe, '--ignore-not-found', '--grace-period=1']);
  for (const name of policyNames().filter((n) => n.startsWith('ks-isolate-'))) kubectl(['-n', NS, 'delete', 'networkpolicy', name]);
  await f.cleanup();
});

const reaches = () => tryKubectl(['--context', 'kind-kubeshield', '-n', NS, 'exec', probe, '--', 'wget', '-q', '-T', '3', '-O', '/dev/null', `http://${ip}:8080/`]).status === 0;
/** A new policy takes a moment to apply: look until it shows, at most a few times. */
async function expectTraffic(open: boolean) {
  for (let i = 0; i < 6 && reaches() !== open; i++) await new Promise((r) => setTimeout(r, 1000));
  expect(reaches()).toBe(open);
}
const snapshot = () => ({ labels: podLabels(target), policies: policyNames() });

async function approvedIsolation() {
  const incidentId = randomUUID();
  const id = await f.insert({ by: analyst, pod: target, uid, incidentId });
  await realResponder(f).loop.tick();
  expect((await f.row(id)).plan_error).toBeNull();
  await f.approve(id, adminUser);
  return { id, incidentId };
}
async function undo(isolation: { id: string; incidentId: string }) {
  const id = await f.insert({ by: analyst, kind: 'undo', undoOf: isolation.id, pod: target, uid, incidentId: isolation.incidentId });
  await realResponder(f).loop.tick();
  const planned = { row: await f.row(id), snapshot: snapshot() };
  await f.approve(id, adminUser);
  await realResponder(f).loop.tick();
  return { planned, row: await f.row(id) };
}

describe('isolate, then undo', () => {
  it('blocks real traffic, and leaves the cluster exactly as before', async () => {
    const before = snapshot();
    await expectTraffic(true);
    const iso = await approvedIsolation();
    await realResponder(f).loop.tick();
    expect((await f.row(iso.id)).result.code).toBeUndefined();
    expect((await f.row(iso.id)).status).toBe('done');
    expect(snapshot()).toEqual({ labels: { ...before.labels, [QUARANTINE_LABEL]: iso.id }, policies: [...before.policies, policyName(iso.id)].sort() });
    await expectTraffic(false);

    const u = await undo(iso);
    expect(u.planned.row.dry_run.calls.map((c: { ok: boolean }) => c.ok)).toEqual([true, true]);
    expect(u.planned.snapshot.policies).toContain(policyName(iso.id)); // the delete dry run deleted nothing
    expect(u.row.status).toBe('done');
    expect(snapshot()).toEqual(before);
    await expectTraffic(true);
  });

  it('with execution off the cluster is untouched', async () => {
    const before = snapshot();
    const iso = await approvedIsolation();
    await realResponder(f, { execute: false }).loop.tick();
    expect((await f.row(iso.id)).status).toBe('simulated');
    expect(snapshot()).toEqual(before);
  });

  it('resume after a crash between the two calls: one policy, one label, done', async () => {
    const before = snapshot();
    const iso = await approvedIsolation();
    await realResponder(f, {
      crashAfter: 'policy',
      crash: () => {
        throw new Error('simulated crash');
      },
    }).loop.tick();
    expect((await f.row(iso.id)).status).toBe('executing');
    expect(snapshot()).toEqual({ labels: before.labels, policies: [...before.policies, policyName(iso.id)].sort() });
    await realResponder(f, { staleSeconds: 0 }).loop.tick();
    expect((await f.row(iso.id)).status).toBe('done');
    expect(snapshot().policies.filter((n) => n.startsWith('ks-isolate-'))).toEqual([policyName(iso.id)]);
    expect(snapshot().labels[QUARANTINE_LABEL]).toBe(iso.id);
    expect((await undo(iso)).row.status).toBe('done');
    expect(snapshot()).toEqual(before);
  });

  it('a patch the API server refuses removes the policy again', async () => {
    const before = snapshot();
    const iso = await approvedIsolation();
    const real = realResponder(f).cluster;
    // Same client, but the real (not dry-run) patch tests a wrong UID: the server says no.
    const sabotaged: Cluster = { ...real, patchPod: (ns, name, ops, o) => real.patchPod(ns, name, o.dryRun ? ops : [{ op: 'test', path: '/metadata/uid', value: 'wrong' }, ...ops], o) };
    const db = new ResponderDb(f.responder, { requestTtlSeconds: 1800, approvedMaxAgeSeconds: 300, staleSeconds: 60 });
    await new ResponderLoop({ db, gate: { ready: async () => sabotaged, report: () => {} }, namespaces: [NS], execute: true, logger: capturingLogger().logger }).tick();
    const row = await f.row(iso.id);
    expect(row.status).toBe('failed');
    expect(row.result.code).toBe('patch_failed');
    expect(snapshot()).toEqual(before);
    expect(row.result.calls.map((c: { verb: string; dry_run: boolean; status: number }) => [c.verb, c.dry_run, c.status]).slice(-4)).toEqual([
      ['create', false, 201],
      ['patch', false, 422],
      ['get', false, 200],
      ['delete', false, 200],
    ]);
  });
});
