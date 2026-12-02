// Configuration checks (section 11): a pure function from an extracted pod to
// the risky settings it has. Each check's NAME is part of the rule name the
// detection rules match ("K8S Config: <name>", rules/detections.yaml), so the
// two must change together.
import path from 'node:path';
import type { ExtractedContainer, ExtractedPod } from './extract.js';

export type CheckId =
  | 'privileged'
  | 'sensitive_host_path'
  | 'host_namespaces'
  | 'dangerous_capability'
  | 'root_or_privesc'
  | 'unpinned_image'
  | 'no_limits'
  | 'default_sa_token';

export type Priority = 'Critical' | 'Error' | 'Warning' | 'Notice' | 'Informational';

export interface CheckDef {
  name: string; // the part after "K8S Config: "
  priority: Priority;
  mitreTag: string | null; // Falco-style tactic tag; posture checks have none
}

export const CHECKS: Record<CheckId, CheckDef> = {
  privileged: { name: 'Privileged container', priority: 'Critical', mitreTag: 'mitre_privilege_escalation' },
  sensitive_host_path: { name: 'Sensitive host path', priority: 'Critical', mitreTag: 'mitre_privilege_escalation' },
  host_namespaces: { name: 'Host namespace sharing', priority: 'Error', mitreTag: 'mitre_privilege_escalation' },
  dangerous_capability: { name: 'Dangerous capability', priority: 'Error', mitreTag: 'mitre_privilege_escalation' },
  root_or_privesc: { name: 'Runs as root or allows privilege escalation', priority: 'Warning', mitreTag: null },
  unpinned_image: { name: 'Unpinned image', priority: 'Notice', mitreTag: null },
  no_limits: { name: 'No resource limits', priority: 'Informational', mitreTag: null },
  default_sa_token: { name: 'Default service account with token mounted', priority: 'Notice', mitreTag: null },
};

export interface Violation {
  checkId: CheckId;
  /** The container concerned, or null for a pod-wide setting. Part of the dedupe key. */
  container: ExtractedContainer | null;
  /** Short, safe detail for the event's output (a path, a capability, a namespace flag). */
  detail: string;
}

// Mounting any of these (or anything under them) from the node can hand the pod the node.
export const SENSITIVE_HOST_PATHS = ['/etc', '/proc', '/root', '/sys', '/run', '/var/run', '/var/lib/kubelet', '/var/lib/docker'];

export const DANGEROUS_CAPABILITIES = ['ALL', 'SYS_ADMIN', 'NET_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'SYS_RAWIO', 'DAC_READ_SEARCH'];

/** Resolves ".." and repeated or trailing slashes, so /var/run/../run/docker.sock cannot slip through. */
export function normalizeHostPath(p: string): string {
  const resolved = path.posix.resolve('/', p);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export function isSensitiveHostPath(p: string): boolean {
  const n = normalizeHostPath(p);
  return n === '/' || SENSITIVE_HOST_PATHS.some((s) => n === s || n.startsWith(`${s}/`));
}

/**
 * True when the image has no digest and its tag is missing or "latest".
 * The tag is read from the LAST path part only: in localhost:5000/app the ":5000"
 * is a registry port, not a tag, so that image is unpinned.
 */
export function isUnpinnedImage(image: string): boolean {
  if (image.includes('@')) return false; // a digest pins it, even with :latest
  const last = image.slice(image.lastIndexOf('/') + 1);
  const colon = last.lastIndexOf(':');
  const tag = colon === -1 ? '' : last.slice(colon + 1);
  return tag === '' || tag === 'latest';
}

function rootOrPrivesc(c: ExtractedContainer, pod: ExtractedPod): string | null {
  const runAsUser = c.runAsUser ?? pod.podRunAsUser;
  const runAsNonRoot = c.runAsNonRoot ?? pod.podRunAsNonRoot;
  if (runAsUser === 0) return 'runAsUser is 0';
  if (runAsNonRoot !== true && (runAsUser === null || runAsUser === 0)) return 'may run as root (no runAsNonRoot or non-zero runAsUser)';
  if (c.allowPrivilegeEscalation !== false) return 'allowPrivilegeEscalation is not false';
  return null;
}

/** Every configuration problem of one pod. */
export function runChecks(pod: ExtractedPod): Violation[] {
  const out: Violation[] = [];

  for (const c of pod.containers) {
    if (c.privileged === true) out.push({ checkId: 'privileged', container: c, detail: 'privileged: true' });

    const caps = c.capabilitiesAdd.map((x) => x.toUpperCase().replace(/^CAP_/, '')).filter((x) => DANGEROUS_CAPABILITIES.includes(x));
    if (caps.length > 0) out.push({ checkId: 'dangerous_capability', container: c, detail: `adds ${[...new Set(caps)].join(', ')}` });

    const root = rootOrPrivesc(c, pod);
    if (root) out.push({ checkId: 'root_or_privesc', container: c, detail: root });

    if (isUnpinnedImage(c.image)) out.push({ checkId: 'unpinned_image', container: c, detail: `image ${c.image}` });

    // Ephemeral (kubectl debug) containers cannot have resources at all, so they are not held to this.
    if (c.kind !== 'ephemeral' && (!c.hasCpuLimit || !c.hasMemoryLimit)) {
      const missing = [!c.hasCpuLimit && 'CPU', !c.hasMemoryLimit && 'memory'].filter(Boolean).join(' and ');
      out.push({ checkId: 'no_limits', container: c, detail: `no ${missing} limit` });
    }
  }

  const sensitive = [...new Set(pod.hostPaths.map((h) => h.path).filter(isSensitiveHostPath).map(normalizeHostPath))];
  if (sensitive.length > 0) out.push({ checkId: 'sensitive_host_path', container: null, detail: `hostPath ${sensitive.join(', ')}` });

  const shared = [pod.hostNetwork && 'hostNetwork', pod.hostPID && 'hostPID', pod.hostIPC && 'hostIPC'].filter(Boolean);
  if (shared.length > 0) out.push({ checkId: 'host_namespaces', container: null, detail: shared.join(', ') });

  // The token can also be disabled on the ServiceAccount itself; the watcher does
  // not read ServiceAccounts (least privilege), so only the pod setting counts.
  if ((pod.serviceAccount ?? 'default') === 'default' && pod.automountServiceAccountToken !== false) {
    out.push({ checkId: 'default_sa_token', container: null, detail: 'default service account, token mounted' });
  }
  return out;
}
