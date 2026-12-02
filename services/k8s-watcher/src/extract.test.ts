import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { extractPod, parseContainerId, podRef } from './extract.js';
import { FULL_ID, testPod } from './testPods.js';

describe('parseContainerId', () => {
  it('removes the runtime prefix and keeps only a 64-hex ID', () => {
    expect(parseContainerId(`containerd://${FULL_ID}`)).toBe(FULL_ID);
    expect(parseContainerId(`cri-o://${FULL_ID.toUpperCase()}`)).toBe(FULL_ID);
    expect(parseContainerId(FULL_ID)).toBe(FULL_ID);
    expect(parseContainerId('containerd://abc')).toBeNull();
    expect(parseContainerId(undefined)).toBeNull();
    expect(parseContainerId('')).toBeNull();
  });
});

describe('extractPod', () => {
  it('copies the allowlisted facts of a hardened pod', () => {
    const pod = extractPod(
      testPod({
        spec: {
          automountServiceAccountToken: false,
          securityContext: { runAsNonRoot: true, runAsUser: 65534 },
          containers: [
            {
              name: 'web',
              image: 'busybox:1.38.0',
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } },
              resources: { limits: { cpu: '100m', memory: '64Mi' } },
            },
          ],
        },
      }),
    );
    expect(pod).toEqual({
      uid: 'uid-payments-1',
      name: 'payments-7fbb7fc75c-t9lgz',
      namespace: 'payments',
      labels: { app: 'payments' },
      owners: [{ kind: 'ReplicaSet', name: 'payments-7fbb7fc75c', controller: true }],
      nodeName: 'kubeshield-worker',
      serviceAccount: 'payments',
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      automountServiceAccountToken: false,
      podRunAsUser: 65534,
      podRunAsNonRoot: true,
      hostPaths: [],
      containers: [
        {
          name: 'web',
          kind: 'app',
          image: 'busybox:1.38.0',
          privileged: null,
          runAsUser: null,
          runAsNonRoot: null,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilitiesAdd: [],
          hasCpuLimit: true,
          hasMemoryLimit: true,
          containerId: FULL_ID,
          imageId: 'docker.io/library/busybox@sha256:abc',
        },
      ],
    });
  });

  it('includes init and ephemeral containers, host paths and host namespaces', () => {
    const pod = extractPod(
      testPod({
        spec: {
          hostNetwork: true,
          hostPID: true,
          initContainers: [{ name: 'setup', image: 'busybox:1.38.0', securityContext: { privileged: true } }],
          containers: [{ name: 'web', image: 'busybox:latest', securityContext: { capabilities: { add: ['SYS_ADMIN'] } } }],
          ephemeralContainers: [{ name: 'debugger', image: 'busybox' }],
          volumes: [{ name: 'sock', hostPath: { path: '/var/run/docker.sock' } }, { name: 'tmp', emptyDir: {} }],
        },
        status: {},
      }),
    )!;
    expect(pod.hostNetwork && pod.hostPID && !pod.hostIPC).toBe(true);
    expect(pod.hostPaths).toEqual([{ path: '/var/run/docker.sock', type: null }]);
    expect(pod.containers.map((c) => [c.name, c.kind, c.privileged, c.capabilitiesAdd, c.containerId])).toEqual([
      ['setup', 'init', true, [], null],
      ['web', 'app', null, ['SYS_ADMIN'], null],
      ['debugger', 'ephemeral', null, [], null],
    ]);
  });

  it('returns null for an object that is not a usable pod', () => {
    expect(extractPod({ metadata: { name: 'x' } })).toBeNull();
  });

  it('never copies env, command, args, annotations or secret and configMap volumes, and never logs them', () => {
    const SECRETS = [
      'SECRET-ENV-hunter2',
      'SECRET-FROM-REF',
      'SECRET-CMD-password=swordfish',
      'SECRET-ARG-token=abc123',
      'SECRET-ANNOTATION-db-password',
      'SECRET-VOLUME-NAME',
      'SECRET-CONFIGMAP-NAME',
      'SECRET-INIT-ENV',
      'SECRET-PROBE-CMD',
    ];
    const pod = testPod({
      metadata: { annotations: { 'example.com/db-password': SECRETS[4]! } },
      spec: {
        initContainers: [{ name: 'init', image: 'busybox:1.38.0', env: [{ name: 'INIT_PASS', value: SECRETS[7] }] }],
        containers: [
          {
            name: 'web',
            image: 'busybox:1.38.0',
            env: [
              { name: 'DB_PASSWORD', value: SECRETS[0] },
              { name: 'API_KEY', valueFrom: { secretKeyRef: { name: SECRETS[1]!, key: 'k' } } },
            ],
            envFrom: [{ secretRef: { name: SECRETS[1]! } }],
            command: ['sh', '-c', SECRETS[2]!],
            args: [SECRETS[3]!],
            livenessProbe: { exec: { command: [SECRETS[8]!] } },
          },
        ],
        volumes: [
          { name: 'creds', secret: { secretName: SECRETS[5] } },
          { name: 'cfg', configMap: { name: SECRETS[6] } },
        ],
      },
    });

    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (l: string) => void lines.push(l) });
    const extracted = extractPod(pod)!;
    logger.info(podRef(extracted), 'pod stored'); // what the watcher logs about a pod

    const everything = JSON.stringify(extracted) + lines.join('');
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(everything).not.toMatch(/DB_PASSWORD|API_KEY|INIT_PASS|creds|annotation/i);
    expect(Object.keys(podRef(extracted)).sort()).toEqual(['namespace', 'pod', 'pod_uid']);
  });
});
