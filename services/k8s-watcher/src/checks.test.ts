import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { V1Pod } from '@kubernetes/client-node';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';
import { isSensitiveHostPath, isUnpinnedImage, normalizeHostPath, runChecks, type CheckId } from './checks.js';
import { extractPod } from './extract.js';
import { testPod } from './testPods.js';

const HARDENED = {
  automountServiceAccountToken: false,
  serviceAccountName: 'app',
  securityContext: { runAsNonRoot: true, runAsUser: 65534 },
  containers: [
    {
      name: 'web',
      image: 'busybox:1.38.0',
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
    },
  ],
};

const checksFor = (spec: object): CheckId[] => runChecks(extractPod(testPod({ spec: { ...HARDENED, ...spec } }))!).map((v) => v.checkId).sort();
const container = (over: object) => ({ containers: [{ ...HARDENED.containers[0], ...over }] });

describe('runChecks: each check fires, and does not fire', () => {
  it('a hardened pod has no violations', () => {
    expect(checksFor({})).toEqual([]);
  });

  it('privileged', () => {
    expect(checksFor(container({ securityContext: { privileged: true, allowPrivilegeEscalation: false } }))).toEqual(['privileged']);
    expect(checksFor(container({ securityContext: { privileged: false, allowPrivilegeEscalation: false } }))).toEqual([]);
  });

  it('privileged also counts for an init container', () => {
    const v = runChecks(
      extractPod(
        testPod({
          spec: { ...HARDENED, initContainers: [{ ...HARDENED.containers[0]!, name: 'setup', securityContext: { privileged: true, allowPrivilegeEscalation: false } }] },
        }),
      )!,
    );
    expect(v.map((x) => [x.checkId, x.container?.name, x.container?.kind])).toEqual([['privileged', 'setup', 'init']]);
  });

  it('sensitive_host_path, including a path that hides behind ".."', () => {
    const hp = (path: string) => checksFor({ volumes: [{ name: 'v', hostPath: { path } }] });
    for (const p of ['/', '/etc', '/var/run/docker.sock', '/var/run/../run/docker.sock', '/proc/', '/var/lib/kubelet/pods', '/root/.ssh', '//etc//shadow'])
      expect(hp(p), p).toEqual(['sensitive_host_path']);
    for (const p of ['/data', '/var/log', '/etcetera', '/var/lib/app', '/tmp']) expect(hp(p), p).toEqual([]);
    expect(normalizeHostPath('/var/run/../run/docker.sock')).toBe('/var/run/docker.sock');
    expect(normalizeHostPath('/var/lib/../run/x')).toBe('/var/run/x');
    expect(normalizeHostPath('/etc/')).toBe('/etc');
  });

  it('host_namespaces', () => {
    expect(checksFor({ hostNetwork: true })).toEqual(['host_namespaces']);
    expect(checksFor({ hostPID: true, hostIPC: true })).toEqual(['host_namespaces']);
    expect(checksFor({ hostNetwork: false })).toEqual([]);
  });

  it('dangerous_capability (with or without the CAP_ prefix); harmless additions are fine', () => {
    const caps = (add: string[]) => checksFor(container({ securityContext: { allowPrivilegeEscalation: false, capabilities: { add } } }));
    for (const c of ['SYS_ADMIN', 'NET_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'DAC_READ_SEARCH', 'ALL', 'CAP_SYS_ADMIN', 'sys_admin'])
      expect(caps([c]), c).toEqual(['dangerous_capability']);
    expect(caps(['NET_BIND_SERVICE', 'CHOWN'])).toEqual([]);
  });

  it('root_or_privesc', () => {
    expect(checksFor({ securityContext: {} })).toEqual(['root_or_privesc']); // nothing says non-root
    expect(checksFor({ securityContext: { runAsUser: 0, runAsNonRoot: true } })).toEqual(['root_or_privesc']);
    expect(checksFor(container({ securityContext: {} }))).toEqual(['root_or_privesc']); // allowPrivilegeEscalation unset
    expect(checksFor({ securityContext: { runAsUser: 1000 } })).toEqual([]); // non-zero user is enough
    expect(checksFor(container({ securityContext: { runAsUser: 1000, allowPrivilegeEscalation: false } }))).toEqual([]);
  });

  it('unpinned_image: the traps from the brief', () => {
    expect(isUnpinnedImage('busybox')).toBe(true);
    expect(isUnpinnedImage('busybox:latest')).toBe(true);
    expect(isUnpinnedImage('localhost:5000/app')).toBe(true); // :5000 is a port, not a tag
    expect(isUnpinnedImage('localhost:5000/app:latest')).toBe(true);
    expect(isUnpinnedImage('busybox:latest@sha256:abc123')).toBe(false); // a digest pins it
    expect(isUnpinnedImage('busybox@sha256:abc123')).toBe(false);
    expect(isUnpinnedImage('busybox:1.38.0')).toBe(false);
    expect(isUnpinnedImage('localhost:5000/team/app:2.1')).toBe(false);
    expect(checksFor(container({ image: 'nginx' }))).toEqual(['unpinned_image']);
  });

  it('no_limits, but not for ephemeral (kubectl debug) containers, which cannot have any', () => {
    expect(checksFor(container({ resources: { limits: { cpu: '1' } } }))).toEqual(['no_limits']);
    expect(checksFor(container({ resources: {} }))).toEqual(['no_limits']);
    const v = runChecks(extractPod(testPod({ spec: { ...HARDENED, ephemeralContainers: [{ name: 'debug', image: 'busybox:1.38.0', securityContext: { allowPrivilegeEscalation: false } }] } }))!);
    expect(v.map((x) => x.checkId)).toEqual([]);
  });

  it('default_sa_token', () => {
    expect(checksFor({ serviceAccountName: undefined, automountServiceAccountToken: undefined })).toEqual(['default_sa_token']);
    expect(checksFor({ serviceAccountName: 'default', automountServiceAccountToken: true })).toEqual(['default_sa_token']);
    expect(checksFor({ serviceAccountName: 'default', automountServiceAccountToken: false })).toEqual([]);
    expect(checksFor({ serviceAccountName: 'app', automountServiceAccountToken: true })).toEqual([]);
  });

  it('names the container in per-container checks and none in pod-wide ones', () => {
    const v = runChecks(extractPod(testPod({ spec: { hostNetwork: true, serviceAccountName: undefined, containers: [{ name: 'web', image: 'busybox:1.38.0', securityContext: { privileged: true } }] } }))!);
    expect(v.map((x) => [x.checkId, x.container?.name ?? null])).toEqual([
      ['privileged', 'web'],
      ['root_or_privesc', 'web'],
      ['no_limits', 'web'],
      ['host_namespaces', null],
      ['default_sa_token', null],
    ]);
  });
});

describe('the demo manifests produce exactly k8s/demo/expected-checks.json', () => {
  const demoDir = fileURLToPath(new URL('../../../k8s/demo/', import.meta.url));
  const expected = JSON.parse(readFileSync(`${demoDir}expected-checks.json`, 'utf8')) as Record<string, string[]>;

  // A pod as Kubernetes would create it from each manifest's pod template.
  function podsFrom(file: string): V1Pod[] {
    const docs = parseAllDocuments(readFileSync(`${demoDir}${file}`, 'utf8')).map((d) => d.toJS());
    return docs
      .filter((d) => d?.kind === 'Deployment' || d?.kind === 'DaemonSet')
      .map((d) => ({
        metadata: { uid: `uid-${d.metadata.name}`, name: `${d.metadata.name}-pod`, namespace: d.metadata.namespace },
        spec: d.spec.template.spec,
      }));
  }

  it.each(['payments.yaml', 'legacy-batch.yaml', 'node-agent.yaml', 'old-cache.yaml'])('%s', (file) => {
    const [pod] = podsFrom(file);
    const p = extractPod(pod!)!;
    const got = runChecks(p).map((v) => v.checkId).sort();
    expect(got).toEqual([...expected[`${p.namespace}/${p.name.replace(/-pod$/, '')}`]!].sort());
  });
});
