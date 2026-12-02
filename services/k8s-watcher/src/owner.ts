// Owner resolution (section 11): turn "pod payments-7fbb7fc75c-t9lgz" into
// "Deployment payments" by following owner references.
//   Pod -> ReplicaSet -> Deployment   (looked up in the local ReplicaSet cache)
//   Pod -> DaemonSet / StatefulSet / Job / Node / anything else   (used directly)
//   Pod with no controller            -> Pod, its own name
import type { ExtractedPod } from './extract.js';

export interface Owner {
  kind: string;
  name: string;
}

/** What the resolver needs from a ReplicaSet: its own controller, if any. */
export interface ReplicaSetInfo {
  owners: { kind: string; name: string; controller: boolean }[];
}

export type ReplicaSetLookup = (namespace: string, name: string) => ReplicaSetInfo | undefined;

export interface ResolveOptions {
  /** Extra tries when a ReplicaSet is not in the cache yet (default 3, one second apart). */
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function controllerOf(owners: ReplicaSetInfo['owners']): Owner | null {
  const c = owners.find((o) => o.controller);
  return c ? { kind: c.kind, name: c.name } : null;
}

export async function resolveOwner(pod: ExtractedPod, lookupReplicaSet: ReplicaSetLookup, opts: ResolveOptions = {}): Promise<Owner> {
  const direct = controllerOf(pod.owners);
  if (!direct) return { kind: 'Pod', name: pod.name };
  if (direct.kind !== 'ReplicaSet') return direct;

  const retries = opts.retries ?? 3;
  const sleep = opts.sleep ?? pause;
  for (let attempt = 0; ; attempt++) {
    const rs = lookupReplicaSet(pod.namespace, direct.name);
    // A ReplicaSet made by a Deployment names it as its controller; a bare one is its own owner.
    if (rs) return controllerOf(rs.owners) ?? direct;
    if (attempt >= retries) return direct; // still unknown: fall back to the ReplicaSet's name
    await sleep(opts.retryDelayMs ?? 1000);
  }
}
