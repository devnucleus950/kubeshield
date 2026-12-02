// Turns a Kubernetes pod into the few facts KubeShield needs, copying an
// ALLOWLIST of fields and nothing else (section 11).
//
// It must NEVER read env, envFrom, command, args, annotations, or the contents of
// secret or configMap volumes: those routinely hold passwords. Every value below
// is picked out by name; nothing is copied wholesale. extract.test.ts feeds it a
// pod full of fake secrets and checks none of them comes out.
import type { V1Container, V1ContainerStatus, V1EphemeralContainer, V1Pod } from '@kubernetes/client-node';

export type ContainerKind = 'app' | 'init' | 'ephemeral';

export interface ExtractedContainer {
  name: string;
  kind: ContainerKind;
  image: string; // as written in the spec
  privileged: boolean | null;
  runAsUser: number | null;
  runAsNonRoot: boolean | null;
  allowPrivilegeEscalation: boolean | null;
  readOnlyRootFilesystem: boolean | null;
  capabilitiesAdd: string[];
  hasCpuLimit: boolean;
  hasMemoryLimit: boolean;
  /** 64 hex characters with the runtime prefix (containerd://) removed; null until the container exists. */
  containerId: string | null;
  imageId: string | null;
}

export interface ExtractedPod {
  uid: string;
  name: string;
  namespace: string;
  labels: Record<string, string>;
  owners: { kind: string; name: string; controller: boolean }[];
  nodeName: string | null;
  serviceAccount: string | null;
  hostNetwork: boolean;
  hostPID: boolean;
  hostIPC: boolean;
  automountServiceAccountToken: boolean | null;
  /** Pod-level defaults that containers inherit (the same two safe fields as per container). */
  podRunAsUser: number | null;
  podRunAsNonRoot: boolean | null;
  hostPaths: { path: string; type: string | null }[];
  containers: ExtractedContainer[];
}

/** "containerd://<64 hex>" (or docker://, cri-o://) to the bare 64-hex ID; anything else to null. */
export function parseContainerId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.replace(/^[a-z0-9-]+:\/\//, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(id) ? id : null;
}

const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

function container(c: V1Container | V1EphemeralContainer, kind: ContainerKind, statuses: Map<string, V1ContainerStatus>): ExtractedContainer {
  const sc = c.securityContext;
  const limits = c.resources?.limits ?? {};
  const status = statuses.get(c.name);
  return {
    name: c.name,
    kind,
    image: c.image ?? '',
    privileged: bool(sc?.privileged),
    runAsUser: int(sc?.runAsUser),
    runAsNonRoot: bool(sc?.runAsNonRoot),
    allowPrivilegeEscalation: bool(sc?.allowPrivilegeEscalation),
    readOnlyRootFilesystem: bool(sc?.readOnlyRootFilesystem),
    capabilitiesAdd: (sc?.capabilities?.add ?? []).filter((x): x is string => typeof x === 'string'),
    hasCpuLimit: limits.cpu !== undefined,
    hasMemoryLimit: limits.memory !== undefined,
    containerId: parseContainerId(status?.containerID),
    imageId: status?.imageID ? status.imageID : null,
  };
}

function statusMap(list: V1ContainerStatus[] | undefined): Map<string, V1ContainerStatus> {
  return new Map((list ?? []).map((s) => [s.name, s]));
}

/** Null for an object that is not a usable pod (no UID, name or namespace). */
export function extractPod(pod: V1Pod): ExtractedPod | null {
  const meta = pod.metadata;
  const spec = pod.spec;
  if (!meta?.uid || !meta.name || !meta.namespace || !spec) return null;
  const status = pod.status;
  const app = statusMap(status?.containerStatuses);
  const init = statusMap(status?.initContainerStatuses);
  const ephemeral = statusMap(status?.ephemeralContainerStatuses);

  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta.labels ?? {})) if (typeof v === 'string') labels[k] = v;

  return {
    uid: meta.uid,
    name: meta.name,
    namespace: meta.namespace,
    labels,
    owners: (meta.ownerReferences ?? []).map((o) => ({ kind: o.kind, name: o.name, controller: o.controller === true })),
    nodeName: spec.nodeName ?? null,
    serviceAccount: spec.serviceAccountName ?? null,
    hostNetwork: spec.hostNetwork === true,
    hostPID: spec.hostPID === true,
    hostIPC: spec.hostIPC === true,
    automountServiceAccountToken: bool(spec.automountServiceAccountToken),
    podRunAsUser: int(spec.securityContext?.runAsUser),
    podRunAsNonRoot: bool(spec.securityContext?.runAsNonRoot),
    hostPaths: (spec.volumes ?? [])
      .filter((v) => v.hostPath?.path)
      .map((v) => ({ path: v.hostPath!.path, type: v.hostPath!.type ? v.hostPath!.type : null })),
    containers: [
      ...(spec.initContainers ?? []).map((c) => container(c, 'init', init)),
      ...spec.containers.map((c) => container(c, 'app', app)),
      ...(spec.ephemeralContainers ?? []).map((c) => container(c, 'ephemeral', ephemeral)),
    ],
  };
}

/** The only pod details that may appear in a log line. */
export function podRef(pod: Pick<ExtractedPod, 'uid' | 'name' | 'namespace'>): { pod_uid: string; pod: string; namespace: string } {
  return { pod_uid: pod.uid, pod: pod.name, namespace: pod.namespace };
}
