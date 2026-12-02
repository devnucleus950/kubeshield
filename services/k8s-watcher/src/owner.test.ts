import { describe, expect, it } from 'vitest';
import { extractPod, type ExtractedPod } from './extract.js';
import { resolveOwner, type ReplicaSetLookup } from './owner.js';
import { testPod } from './testPods.js';

const podOwnedBy = (owners: { kind: string; name: string; controller?: boolean }[], name = 'p-1'): ExtractedPod =>
  extractPod(
    testPod({
      name,
      metadata: { ownerReferences: owners.map((o) => ({ apiVersion: 'v1', uid: 'u', controller: true, ...o })) },
    }),
  )!;

const replicaSets: ReplicaSetLookup = (ns, name) =>
  (<Record<string, ReturnType<ReplicaSetLookup>>>{
    'payments/payments-7fbb7fc75c': { owners: [{ kind: 'Deployment', name: 'payments', controller: true }] },
    'payments/bare-rs': { owners: [] },
  })[`${ns}/${name}`];

const noSleep = { sleep: async () => undefined };

describe('resolveOwner', () => {
  it('follows Pod -> ReplicaSet -> Deployment through the ReplicaSet cache', async () => {
    expect(await resolveOwner(podOwnedBy([{ kind: 'ReplicaSet', name: 'payments-7fbb7fc75c' }]), replicaSets, noSleep)).toEqual({
      kind: 'Deployment',
      name: 'payments',
    });
  });

  it.each(['DaemonSet', 'StatefulSet', 'Job'])('uses a %s owner directly', async (kind) => {
    expect(await resolveOwner(podOwnedBy([{ kind, name: 'thing' }]), replicaSets, noSleep)).toEqual({ kind, name: 'thing' });
  });

  it('reports a bare pod as Pod and its own name', async () => {
    expect(await resolveOwner(podOwnedBy([], 'lonely'), replicaSets, noSleep)).toEqual({ kind: 'Pod', name: 'lonely' });
  });

  it('accepts a mirror (static) pod owned by its Node', async () => {
    expect(await resolveOwner(podOwnedBy([{ kind: 'Node', name: 'kubeshield-control-plane' }]), replicaSets, noSleep)).toEqual({
      kind: 'Node',
      name: 'kubeshield-control-plane',
    });
  });

  it('ignores owner references that are not the controller', async () => {
    expect(await resolveOwner(podOwnedBy([{ kind: 'ConfigMap', name: 'x', controller: false }], 'p2'), replicaSets, noSleep)).toEqual({
      kind: 'Pod',
      name: 'p2',
    });
  });

  it('a ReplicaSet with no controller of its own is the owner', async () => {
    expect(await resolveOwner(podOwnedBy([{ kind: 'ReplicaSet', name: 'bare-rs' }]), replicaSets, noSleep)).toEqual({
      kind: 'ReplicaSet',
      name: 'bare-rs',
    });
  });

  it('retries a ReplicaSet missing from the cache 3 times, one second apart, then falls back to its name', async () => {
    const waits: number[] = [];
    let lookups = 0;
    const missing: ReplicaSetLookup = () => {
      lookups += 1;
      return undefined;
    };
    const owner = await resolveOwner(podOwnedBy([{ kind: 'ReplicaSet', name: 'new-rs' }]), missing, { sleep: async (ms) => void waits.push(ms) });
    expect(owner).toEqual({ kind: 'ReplicaSet', name: 'new-rs' });
    expect(lookups).toBe(4); // first try plus 3 retries
    expect(waits).toEqual([1000, 1000, 1000]);
  });

  it('finds a ReplicaSet that appears in the cache during the retries', async () => {
    let lookups = 0;
    const late: ReplicaSetLookup = () => (++lookups === 2 ? { owners: [{ kind: 'Deployment', name: 'web', controller: true }] } : undefined);
    expect(await resolveOwner(podOwnedBy([{ kind: 'ReplicaSet', name: 'web-abc' }]), late, noSleep)).toEqual({ kind: 'Deployment', name: 'web' });
  });
});
