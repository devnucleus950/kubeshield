// Process tree reconstruction: "what started what", from the events behind one
// incident's detections. Pure: no clock, no ids from outside the input, no I/O.
// The same set of events gives the same tree in any arrival order.
//
// Rules (the numbers are the ones the tests refer to):
// 1. A node is a process in one container: identity (container_id, pid, generation).
// 2. An event maps to the latest generation of (container, pid):
//    none -> generation 0; observed but exe path or command line differs -> next
//    generation (pid reuse or exec); a stub whose name matches -> upgraded in place;
//    a stub whose name differs -> next generation; otherwise the same process.
// 3. Parent = latest generation of (container, ppid) first seen no later than the
//    child; if none, a stub is created for it.
// 4. Stubs are inferred from another event's parent (or ancestor) fields.
// 5. PID 1, or no known parent, is a root; a ppid with no parent node sets parent_missing.
// 6. A link that would make a node its own ancestor is skipped (parent_missing).
//    Ancestor lists are followed at most 32 levels.
// 7. At most 500 nodes: the 500 first seen are kept and the tree is marked truncated.
//
// Known limits, pinned by tests: a pid reused by a process with the same exe and
// command line is treated as one process; if a parent exits and its children are
// re-parented to PID 1, the first parent seen wins.
import { compareEvents, type EventContext } from './types.js';

export const TREE_LIMITS = { maxNodes: 500, maxDepth: 32, maxCmdline: 4096 } as const;

export interface TreeInput extends EventContext {
  /** Ids of the detections this event fired that belong to the incident. */
  detectionIds: readonly string[];
}

export interface TreeNode {
  nodeId: number; // 1..n, in (first_seen, container, pid, generation) order
  containerId: string | null;
  pid: number;
  generation: number;
  parentNodeId: number | null;
  parentPid: number | null;
  parentMissing: boolean;
  stub: boolean;
  isRoot: boolean;
  name: string | null;
  parentName: string | null;
  exePath: string | null;
  cmdline: string | null;
  firstSeenMs: number;
  lastSeenMs: number;
  detectionCount: number;
  /** Sorted. Not stored in the database; used for rendering. */
  detectionIds: string[];
}

export interface ProcessTree {
  nodes: TreeNode[];
  truncated: boolean;
  /** Events that carried no pid at all, so could not be placed. */
  eventsWithoutProcess: number;
}

interface Work {
  containerId: string | null;
  pid: number;
  generation: number;
  parent: Work | null;
  parentPid: number | null;
  parentMissing: boolean;
  linked: boolean; // a parent was decided (found, created, or refused): first parent seen wins
  stub: boolean;
  name: string | null;
  parentName: string | null;
  exePath: string | null;
  cmdline: string | null;
  firstSeenMs: number;
  lastSeenMs: number;
  detectionIds: Set<string>;
}

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const key = (containerId: string | null, pid: number) => `${containerId ?? ''}\u0000${pid}`;
const usablePpid = (ppid: number | null): number | null => (ppid !== null && ppid > 0 ? ppid : null);

function cap(cmdline: string | null, max: number): string | null {
  if (cmdline === null) return null;
  return cmdline.length > max ? cmdline.slice(0, max) : cmdline;
}

/** Both known and different. A missing field on one side is not evidence of a different process. */
function differs(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a !== b;
}

function namesMatch(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

export function buildTree(inputs: readonly TreeInput[], limits: { maxNodes: number; maxDepth: number; maxCmdline: number } = TREE_LIMITS): ProcessTree {
  // Same set of events, same order, whatever order they arrived in. Duplicates merge.
  const byEvent = new Map<string, TreeInput & { ids: Set<string> }>();
  for (const input of inputs) {
    const seen = byEvent.get(input.eventId);
    if (seen) for (const id of input.detectionIds) seen.ids.add(id);
    else byEvent.set(input.eventId, { ...input, ids: new Set(input.detectionIds) });
  }
  const events = [...byEvent.values()].sort(compareEvents);

  const generations = new Map<string, Work[]>(); // key -> generations in creation order
  const all: Work[] = [];
  let eventsWithoutProcess = 0;

  const create = (containerId: string | null, pid: number, firstSeenMs: number, stub: boolean): Work => {
    const k = key(containerId, pid);
    const gens = generations.get(k) ?? [];
    const node: Work = {
      containerId, pid, generation: gens.length, parent: null, parentPid: null, parentMissing: false, linked: false,
      stub, name: null, parentName: null, exePath: null, cmdline: null,
      firstSeenMs, lastSeenMs: firstSeenMs, detectionIds: new Set(),
    };
    gens.push(node);
    generations.set(k, gens);
    all.push(node);
    return node;
  };

  // Rule 3: the parent is the latest generation first seen no later than the child.
  const findParent = (containerId: string | null, pid: number, notAfterMs: number): Work | null => {
    const gens = generations.get(key(containerId, pid)) ?? [];
    for (let i = gens.length - 1; i >= 0; i--) if (gens[i]!.firstSeenMs <= notAfterMs) return gens[i]!;
    return null;
  };

  // Rule 6: would `parent` (or one of its ancestors) be `child`?
  const wouldCycle = (child: Work, parent: Work): boolean => {
    let cur: Work | null = parent;
    for (let steps = 0; cur !== null && steps <= all.length; steps++) {
      if (cur === child) return true;
      cur = cur.parent;
    }
    return false;
  };

  /** Links child to (container, ppid), creating a stub if needed. First decision wins. */
  const link = (child: Work, ppid: number | null, parentName: string | null): Work | null => {
    if (child.linked) return child.parent;
    if (child.pid === 1) {
      child.linked = true; // the container's first process: always a root
      return null;
    }
    const p = usablePpid(ppid);
    if (p === null) {
      child.linked = true;
      return null;
    }
    child.parentPid = p;
    if (child.parentName === null) child.parentName = parentName;
    let parent = findParent(child.containerId, p, child.firstSeenMs);
    if (parent === null) {
      parent = create(child.containerId, p, child.firstSeenMs, true); // rule 4
      parent.name = parentName;
    }
    child.linked = true;
    if (wouldCycle(child, parent)) {
      child.parentMissing = true;
      return null;
    }
    child.parent = parent;
    return parent;
  };

  for (const ev of events) {
    const proc = ev.process;
    if (proc.pid === null) {
      eventsWithoutProcess++;
      continue;
    }
    const cmdline = cap(proc.cmdline, limits.maxCmdline);
    const gens = generations.get(key(ev.containerId, proc.pid));
    const latest = gens?.at(-1);
    let node: Work;
    if (!latest) {
      node = create(ev.containerId, proc.pid, ev.eventTimeMs, false);
    } else if (latest.stub) {
      if (namesMatch(latest.name, proc.name)) {
        node = latest; // rule 2: upgrade the stub in place
        node.stub = false;
      } else {
        node = create(ev.containerId, proc.pid, ev.eventTimeMs, false);
      }
    } else if (differs(latest.exePath, proc.exePath) || differs(latest.cmdline, cmdline)) {
      node = create(ev.containerId, proc.pid, ev.eventTimeMs, false); // pid reuse or exec
    } else {
      node = latest; // the same process again
    }
    node.name ??= proc.name;
    node.exePath ??= proc.exePath;
    node.cmdline ??= cmdline;
    node.lastSeenMs = Math.max(node.lastSeenMs, ev.eventTimeMs);
    for (const id of ev.ids) node.detectionIds.add(id);

    let parent = link(node, proc.ppid, proc.parentName);

    // Ancestors above the parent: [parent, grandparent, ...], nearest first.
    const anc = ev.ancestors;
    if (parent && anc && anc.length > 1 && anc[0]!.pid === usablePpid(proc.ppid)) {
      const depth = Math.min(anc.length, limits.maxDepth);
      for (let i = 1; i < depth && parent; i++) {
        parent = link(parent, anc[i]!.pid, anc[i]!.name);
      }
    }
  }

  // Rule 7: keep the earliest nodes, number them in a stable order.
  const order = (a: Work, b: Work) =>
    a.firstSeenMs - b.firstSeenMs ||
    cmpStr(a.containerId ?? '', b.containerId ?? '') ||
    a.pid - b.pid ||
    a.generation - b.generation;
  const sorted = [...all].sort(order);
  const truncated = sorted.length > limits.maxNodes;
  const kept = truncated ? sorted.slice(0, limits.maxNodes) : sorted;
  const ids = new Map(kept.map((n, i) => [n, i + 1]));

  const nodes: TreeNode[] = kept.map((n) => {
    const parentNodeId = n.parent ? (ids.get(n.parent) ?? null) : null;
    const parentMissing = n.parentMissing || (n.parent !== null && parentNodeId === null);
    return {
      nodeId: ids.get(n)!,
      containerId: n.containerId,
      pid: n.pid,
      generation: n.generation,
      parentNodeId,
      parentPid: n.parentPid,
      parentMissing,
      stub: n.stub,
      isRoot: n.pid === 1 || parentNodeId === null,
      name: n.name,
      parentName: n.parentName,
      exePath: n.exePath,
      cmdline: n.cmdline,
      firstSeenMs: n.firstSeenMs,
      lastSeenMs: n.lastSeenMs,
      detectionCount: n.detectionIds.size,
      detectionIds: [...n.detectionIds].sort(),
    };
  });
  return { nodes, truncated, eventsWithoutProcess };
}

/** Longest root-to-leaf path, counted in nodes. Iterative: safe on deep input. */
export function treeDepth(tree: ProcessTree): number {
  const byId = new Map(tree.nodes.map((n) => [n.nodeId, n]));
  let best = 0;
  for (const n of tree.nodes) {
    let depth = 1;
    let cur = n;
    while (cur.parentNodeId !== null && depth <= tree.nodes.length) {
      cur = byId.get(cur.parentNodeId)!;
      depth++;
    }
    best = Math.max(best, depth);
  }
  return best;
}
