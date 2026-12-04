// Draws a stored process tree in the section 9 format:
//
//   [sh] pid 1 (inferred)
//   └─ bash  pid 214  → KS-RT-001 (execution)
//      ├─ cat /etc/shadow  pid 220  → KS-RT-004 (credential access)
//      └─ curl ...  pid 221  → KS-RT-002 (command and control)
//
// Children are sorted by first_seen, then pid (then generation and node id, so the
// order is total). Stubs are drawn in brackets and marked "(inferred)". Rendering is
// iterative (an explicit stack), so a 500-node chain cannot overflow the call stack.
// Names and command lines come from inside monitored containers: they go through
// the Phase 3 sanitiser (escape sequences, control, bidi and zero-width characters
// removed) and are shortened before printing.
import { sanitize } from '@kubeshield/correlation';

export interface RenderNode {
  nodeId: number;
  containerId: string | null;
  pid: number;
  generation: number;
  parentNodeId: number | null;
  parentPid: number | null;
  parentMissing: boolean;
  stub: boolean;
  name: string | null;
  cmdline: string | null;
  firstSeenMs: number;
  detectionIds: readonly string[];
}

export interface RuleRef {
  ruleId: string;
  stage: string;
}

export const CMDLINE_SHOWN = 120;
// The drawing characters, exported so tests can stay ASCII-only.
export const TEE = '\u251c\u2500 '; // "|- "
export const ELBOW = '\u2514\u2500 '; // "`- "
export const PIPE = '\u2502  ';
export const ARROW = '\u2192';

const order = (a: RenderNode, b: RenderNode) =>
  a.firstSeenMs - b.firstSeenMs || a.pid - b.pid || a.generation - b.generation || a.nodeId - b.nodeId;

/** "KS-RT-001 (execution), KS-RT-002 x2 (command and control)": each rule once, sorted by rule id. */
export function ruleList(detectionIds: readonly string[], rules: ReadonlyMap<string, RuleRef>): string {
  const counts = new Map<string, { stage: string; n: number }>();
  for (const id of detectionIds) {
    const r = rules.get(id);
    if (!r) continue;
    const c = counts.get(r.ruleId);
    if (c) c.n++;
    else counts.set(r.ruleId, { stage: r.stage, n: 1 });
  }
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([rule, { stage, n }]) => `${sanitize(rule, 40)}${n > 1 ? ` x${n}` : ''} (${sanitize(stage, 40).replace(/_/g, ' ')})`)
    .join(', ');
}

export function nodeLabel(n: RenderNode, rules: ReadonlyMap<string, RuleRef>): string {
  const gen = n.generation > 0 ? ` (reused pid, generation ${n.generation})` : '';
  const missing = n.parentMissing && n.parentPid !== null ? ` (parent pid ${n.parentPid} not seen)` : '';
  if (n.stub) return `[${sanitize(n.name ?? '?', 40)}] pid ${n.pid} (inferred)${gen}${missing}`;
  const what = sanitize(n.cmdline ?? n.name ?? '?', CMDLINE_SHOWN);
  const fired = ruleList(n.detectionIds, rules);
  return `${what}  pid ${n.pid}${gen}${missing}${fired ? `  ${ARROW} ${fired}` : ''}`;
}

/**
 * Returns the tree as lines. A node whose parent is not in the list (a root, or a
 * parent cut by the 500-node cap) starts a new top-level tree. When the nodes span
 * more than one container, each container's trees get a "container <id>" heading.
 */
export function renderTree(nodes: readonly RenderNode[], rules: ReadonlyMap<string, RuleRef>): string[] {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const children = new Map<number, RenderNode[]>();
  const roots: RenderNode[] = [];
  for (const n of nodes) {
    if (n.parentNodeId !== null && n.parentNodeId !== n.nodeId && byId.has(n.parentNodeId)) {
      const list = children.get(n.parentNodeId) ?? [];
      list.push(n);
      children.set(n.parentNodeId, list);
    } else roots.push(n);
  }
  for (const list of children.values()) list.sort(order);
  roots.sort((a, b) => cmp(a.containerId ?? '', b.containerId ?? '') || order(a, b));
  const containers = new Set(nodes.map((n) => n.containerId ?? ''));

  const lines: string[] = [];
  const seen = new Set<number>();
  let lastContainer: string | null = null;
  // Stored trees have no cycles (buildTree guards against them). If rows ever did form
  // one, its nodes would have no root: draw them as extra top-level trees, never drop them.
  const reachable = new Set<number>();
  const walk = [...roots];
  while (walk.length > 0) {
    const n = walk.pop()!;
    if (reachable.has(n.nodeId)) continue;
    reachable.add(n.nodeId);
    walk.push(...(children.get(n.nodeId) ?? []));
  }
  for (const n of [...nodes].sort(order)) {
    if (reachable.has(n.nodeId)) continue;
    roots.push(n);
    const again = [n];
    while (again.length > 0) {
      const m = again.pop()!;
      if (reachable.has(m.nodeId)) continue;
      reachable.add(m.nodeId);
      again.push(...(children.get(m.nodeId) ?? []));
    }
  }
  for (const root of roots) {
    const container = root.containerId ?? '';
    if (containers.size > 1 && container !== lastContainer) {
      lines.push(`container ${container ? sanitize(container, 64) : '(unknown)'}`);
      lastContainer = container;
    }
    const indent = containers.size > 1 ? '  ' : '';
    // [node, prefix for its own line, prefix for its children's lines]
    const stack: [RenderNode, string, string][] = [[root, indent, indent]];
    while (stack.length > 0) {
      const [n, own, below] = stack.pop()!;
      if (seen.has(n.nodeId)) continue; // stored trees have no cycles; never loop if one did
      seen.add(n.nodeId);
      lines.push(own + nodeLabel(n, rules));
      const kids = children.get(n.nodeId) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) {
        const last = i === kids.length - 1;
        stack.push([kids[i]!, `${below}${last ? ELBOW : TEE}`, `${below}${last ? '   ' : PIPE}`]);
      }
    }
  }
  return lines;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
