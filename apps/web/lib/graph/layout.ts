// The process graph's model (section 9): nodes and edges with fixed positions, computed once
// on the server per incident, so React Flow never re-lays out (section 14). Left to right:
// one column per tree depth; leaves stacked top to bottom; a parent centred on its children.
// Iterative throughout (no recursion), each node placed once.
import { capitalise, numberWord } from '../format';
import type { Detection, Incident, ProcessNode, TimelineEntry } from '../schemas';
import { isDanger, stageText } from '../stages';
import { cut, walkTree } from '../story';

/** Above this many processes (or when the API cut the tree) the page shows the text tree. */
export const GRAPH_NODE_LIMIT = 150;

export const NODE_H = 64;
const ROW_GAP = 36;
const COL_GAP = 96;
const MIN_W = 150;
const MAX_W = 340;
const CHAR_W = 8.5; // JetBrains Mono at 14px
const SUB_CHAR_W = 7.3; // and at 12px
const LABEL_MAX = 38;

export type NodeKind = 'stub' | 'plain' | 'danger' | 'top';

export interface GraphNodeData {
  [key: string]: unknown;
  kind: NodeKind;
  /** Command line (cut) or name; "sh · pid 1" for an inferred node. */
  label: string;
  /** "217 · KS-RT-012 discovery", "220 · KS-RT-004 · score 80", "inferred". */
  sub: string;
  // Selected-process panel
  command: string;
  pid: number;
  generation: number;
  parent: string | null;
  seen: string;
  rules: { id: string; name: string | null; count: number }[];
  stages: string[];
  score: number | null;
  highest: boolean;
}

export interface GraphNode {
  id: string;
  x: number;
  y: number;
  w: number;
  data: GraphNodeData;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  danger: boolean;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  topId: string | null;
  width: number;
  height: number;
}

export function ruleNames(timeline: readonly TimelineEntry[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of timeline) if (!m.has(e.rule_id)) m.set(e.rule_id, e.rule_name);
  return m;
}

/** The node behind the highest-scoring detection (ties: the earlier node in tree order). */
function topNode(all: readonly ProcessNode[], byId: ReadonlyMap<string, Detection>): ProcessNode | null {
  let best: ProcessNode | null = null;
  let bestScore = -1;
  for (const n of all) {
    for (const id of n.detection_ids) {
      const s = byId.get(id)?.score ?? -1;
      if (s > bestScore) {
        bestScore = s;
        best = n;
      }
    }
  }
  return best;
}

/** Wide enough for the longer of the two lines (the sub line is 12px: about 7.3px a character). */
export function nodeWidth(d: Pick<GraphNodeData, 'label' | 'sub'>): number {
  const need = Math.max(d.label.length * CHAR_W, d.sub.length * SUB_CHAR_W);
  return Math.max(MIN_W, Math.min(MAX_W, Math.round(need + 40)));
}

export function graphModel(i: Pick<Incident, 'process_tree' | 'detections' | 'explanation'>): GraphModel {
  const roots = i.process_tree.roots;
  const all = walkTree(roots);
  const byId = new Map(i.detections.map((d) => [d.detection_id, d]));
  const names = ruleNames(i.explanation.timeline);
  const top = topNode(all, byId);
  const parentOf = new Map<ProcessNode, ProcessNode>();
  for (const n of all) for (const c of n.children) if (!parentOf.has(c)) parentOf.set(c, n);

  const data = new Map<ProcessNode, GraphNodeData>();
  for (const n of all) {
    const ds = n.detection_ids.map((id) => byId.get(id)).filter((d): d is Detection => !!d);
    const counts = new Map<string, number>();
    for (const d of ds) counts.set(d.rule_id, (counts.get(d.rule_id) ?? 0) + 1);
    const rules = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, count]) => ({ id, name: names.get(id) ?? null, count }));
    const stages = [...new Set(ds.map((d) => stageText(d.stage)))];
    const score = ds.length ? Math.max(...ds.map((d) => d.score)) : null;
    const danger = ds.some((d) => isDanger(d.stage));
    const kind: NodeKind = n.stub ? 'stub' : n === top ? 'top' : danger ? 'danger' : 'plain';
    const command = n.cmdline || n.name || '?';
    const ruleText = rules.map((r) => (r.count > 1 ? `${r.id} ×${r.count}` : r.id)).join(' · ');
    let sub: string;
    if (n.stub) sub = 'inferred';
    else if (n === top && score !== null) sub = `${n.pid} · ${ruleText} · score ${score}`;
    else if (rules.length === 1 && stages.length === 1) sub = `${n.pid} · ${ruleText} ${stages[0]}`;
    else sub = ruleText ? `${n.pid} · ${ruleText}` : String(n.pid);
    const parent = parentOf.get(n);
    data.set(n, {
      kind,
      label: n.stub ? `${n.name ?? '?'} · pid ${n.pid}` : cut(command, LABEL_MAX),
      sub,
      command,
      pid: n.pid,
      generation: n.generation,
      parent: parent ? `${parent.name ?? '?'} · ${parent.pid}` : n.parent_pid !== null ? `pid ${n.parent_pid} (not seen)` : null,
      seen: `${n.first_seen.slice(11, 19)} UTC`,
      rules,
      stages,
      score,
      highest: n === top,
    });
  }

  // Depths and column widths.
  const depth = new Map<ProcessNode, number>();
  for (const n of all) depth.set(n, parentOf.has(n) ? depth.get(parentOf.get(n)!)! + 1 : 0);
  const colW: number[] = [];
  for (const n of all) {
    const d = depth.get(n)!;
    colW[d] = Math.max(colW[d] ?? 0, nodeWidth(data.get(n)!));
  }
  const colX: number[] = [];
  colW.forEach((w, d) => (colX[d] = d === 0 ? 0 : colX[d - 1]! + colW[d - 1]! + COL_GAP));

  // y: post-order without recursion; leaves take the next row, parents centre on children.
  const y = new Map<ProcessNode, number>();
  let row = 0;
  const stack: [ProcessNode, boolean][] = [...roots].reverse().map((r) => [r, false]);
  const placed = new Set<ProcessNode>();
  while (stack.length) {
    const [n, expanded] = stack.pop()!;
    if (expanded) {
      const kids = n.children.filter((c) => y.has(c));
      if (kids.length === 0) y.set(n, row++ * (NODE_H + ROW_GAP));
      else y.set(n, (y.get(kids[0]!)! + y.get(kids.at(-1)!)!) / 2);
      continue;
    }
    if (placed.has(n)) continue;
    placed.add(n);
    stack.push([n, true]);
    for (let k = n.children.length - 1; k >= 0; k--) if (!placed.has(n.children[k]!)) stack.push([n.children[k]!, false]);
  }

  const id = (n: ProcessNode) => `n${n.node_id}`;
  const nodes: GraphNode[] = all.map((n) => ({ id: id(n), x: colX[depth.get(n)!]!, y: y.get(n)!, w: nodeWidth(data.get(n)!), data: data.get(n)! }));
  const edges: GraphEdge[] = [];
  for (const n of all) {
    const p = parentOf.get(n);
    if (!p) continue;
    const k = data.get(n)!.kind;
    edges.push({ id: `${id(p)}-${id(n)}`, source: id(p), target: id(n), danger: k === 'danger' || k === 'top' });
  }
  const width = nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const height = nodes.reduce((m, n) => Math.max(m, n.y + NODE_H), 0);
  return { nodes, edges, topId: top ? id(top) : null, width, height };
}

/**
 * The graph headline: simple and count-based (decision of 2026-12-05), e.g.
 * "One bash. Five children. Three at credential access or later."
 */
export function graphHeadline(roots: readonly ProcessNode[], detections: readonly Detection[]): string {
  const real = walkTree(roots).filter((n) => !n.stub);
  if (real.length === 0) return 'No processes on file.';
  const hub = real.reduce((best, n) => (n.children.length > best.children.length ? n : best), real[0]!);
  const dangerIds = new Set(detections.filter((d) => isDanger(d.stage)).map((d) => d.detection_id));
  const danger = real.filter((n) => n.detection_ids.some((id) => dangerIds.has(id))).length;
  const parts: string[] = [];
  if (hub.children.length > 0) {
    parts.push(`One ${hub.name ?? 'process'}.`);
    parts.push(`${numberWord(hub.children.length)} ${hub.children.length === 1 ? 'child' : 'children'}.`);
  } else {
    parts.push(`${numberWord(real.length)} ${real.length === 1 ? 'process' : 'processes'}.`);
  }
  if (danger > 0) parts.push(`${numberWord(danger)} at credential access or later.`);
  return capitalise(parts.join(' '));
}
