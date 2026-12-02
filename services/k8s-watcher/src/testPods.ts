// Pod objects for tests, shaped like what the Kubernetes API returns.
// (Test helper only; not used by the watcher itself.)
import type { V1Pod } from '@kubernetes/client-node';

export const FULL_ID = '45baa29390b39555f6a23c0bd3a209b29ce82be6b450d135ee6883a1878d9221';

export function testPod(overrides: { uid?: string; name?: string; namespace?: string; spec?: Partial<NonNullable<V1Pod['spec']>>; metadata?: Partial<NonNullable<V1Pod['metadata']>>; status?: V1Pod['status'] } = {}): V1Pod {
  const name = overrides.name ?? 'payments-7fbb7fc75c-t9lgz';
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      uid: overrides.uid ?? 'uid-payments-1',
      name,
      namespace: overrides.namespace ?? 'payments',
      labels: { app: 'payments' },
      ownerReferences: [{ apiVersion: 'apps/v1', kind: 'ReplicaSet', name: 'payments-7fbb7fc75c', uid: 'rs-uid', controller: true }],
      ...overrides.metadata,
    },
    spec: {
      nodeName: 'kubeshield-worker',
      serviceAccountName: 'payments',
      containers: [{ name: 'web', image: 'busybox:1.38.0' }],
      ...overrides.spec,
    },
    status: overrides.status ?? { containerStatuses: [{ name: 'web', containerID: `containerd://${FULL_ID}`, imageID: 'docker.io/library/busybox@sha256:abc', image: 'busybox:1.38.0', ready: true, restartCount: 0 }] },
  } as V1Pod;
}
