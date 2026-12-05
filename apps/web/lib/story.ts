// Pure models for the incident story page: the time window, the timeline grouped by
// second (with the command lines of the processes behind each second's detections, taken
// from the API's process tree) and the text tree. Every word and number comes from the
// API's incident; nothing here invents a claim.
import { groupBySecond } from './format';
import type { Detection, Incident, ProcessNode, TimelineEntry } from './schemas';
import { isDanger, stageText } from './stages';

/** "2026-12-04 08:27:36 → :51 UTC", "... → 08:31:02 UTC", or both dates in full. */
export function timeWindow(firstIso: string, lastIso: string): string {
  const d1 = firstIso.slice(0, 10);
  const t1 = firstIso.slice(11, 19);
  const d2 = lastIso.slice(0, 10);
  const t2 = lastIso.slice(11, 19);
  const start = `${d1} ${t1}`;
  if (d1 !== d2) return `${start} → ${d2} ${t2} UTC`;
  if (t1 === t2) return `${start} UTC`;
  if (t1.slice(0, 5) === t2.slice(0, 5)) return `${start} → :${t2.slice(6)} UTC`;
  return `${start} → ${t2} UTC`;
}

/** "15 s", "4 min 5 s", "2 h 3 min" (whole seconds between two ISO times). */
export function duration(firstIso: string, lastIso: string, long = false): string {
  const s = Math.max(0, Math.round((Date.parse(lastIso) - Date.parse(firstIso)) / 1000));
  if (s < 60) return long ? `${s} ${s === 1 ? 'second' : 'seconds'}` : `${s} s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const m = Math.floor((s % 3600) / 60);
  return m ? `${Math.floor(s / 3600)} h ${m} min` : `${Math.floor(s / 3600)} h`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "9 detections · 4 stages · 15 s" (+ "· 3 dropped" when the cap dropped some). */
export function riskFacts(i: Pick<Incident, 'detection_count' | 'dropped_count' | 'stages' | 'first_event_time' | 'last_event_time'>): string {
  const parts = [plural(i.detection_count, 'detection'), plural(i.stages.length, 'stage'), duration(i.first_event_time, i.last_event_time)];
  if (i.dropped_count > 0) parts.push(`${i.dropped_count} dropped`);
  return parts.join(' · ');
}

/** Every node of the tree, parents before children, without recursion. */
export function walkTree(roots: readonly ProcessNode[]): ProcessNode[] {
  const out: ProcessNode[] = [];
  const stack = [...roots].reverse();
  const seen = new Set<ProcessNode>();
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return out;
}

const CMD_MAX = 160;
export const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface StoryGroup {
  time: string; // HH:MM:SS
  date: string;
  /** "execution", "command and control" (distinct, in order). */
  stages: string[];
  /** "KS-RT-012 ×2", "KS-RT-006" (in the timeline's order). */
  rules: string[];
  /** The rule names of the group, each once: the line's bold words. */
  names: string[];
  facts: string[];
  /** Command lines of the processes behind this second's detections (distinct, at most 3). */
  commands: string[];
  danger: boolean;
}

/** The timeline grouped by second, with the command lines from the process tree. */
export function storyTimeline(timeline: readonly TimelineEntry[], detections: readonly Detection[], roots: readonly ProcessNode[]): StoryGroup[] {
  // detection id -> command line of the process it fired on
  const cmdOf = new Map<string, string>();
  for (const n of walkTree(roots)) {
    const cmd = n.cmdline ?? n.name;
    if (!cmd || n.stub) continue;
    for (const id of n.detection_ids) if (!cmdOf.has(id)) cmdOf.set(id, cmd);
  }
  // Each timeline entry stands for `count` detections of its rule, in time order (the
  // explanation folds repeats into one entry): hand them out in that order.
  const queues = new Map<string, string[]>();
  for (const d of [...detections].sort((a, b) => (a.event_time < b.event_time ? -1 : a.event_time > b.event_time ? 1 : 0))) {
    const q = queues.get(d.rule_id);
    if (q) q.push(d.detection_id);
    else queues.set(d.rule_id, [d.detection_id]);
  }
  const take = (e: TimelineEntry) => (queues.get(e.rule_id) ?? []).splice(0, e.count);

  return groupBySecond(timeline).map((g) => {
    const ids = g.entries.flatMap(take);
    const commands = [...new Set(ids.map((id) => cmdOf.get(id)).filter((c): c is string => !!c))].slice(0, 3).map((c) => cut(c, CMD_MAX));
    return {
      time: g.time,
      date: g.date,
      stages: [...new Set(g.entries.map((e) => stageText(e.stage)))],
      rules: g.entries.map((e) => (e.count > 1 ? `${e.rule_id} ×${e.count}` : e.rule_id)),
      names: [...new Set(g.entries.map((e) => e.rule_name))],
      facts: [...new Set(g.entries.map((e) => e.fact))],
      commands,
      danger: g.danger,
    };
  });
}

// ---- The text tree ("05 / Who started what") ----

export interface TreeRow {
  kind: 'container' | 'node';
  /** Box-drawing prefix: "", "└─ ", "│  ├─ " ... */
  prefix: string;
  label: string;
  /** "pid 214", plus "(reused pid, generation 2)" / "(parent pid 9 not seen)". */
  pid: string;
  rules: string;
  danger: boolean;
  stub: boolean;
  nodeId: number;
}

export const TREE_ROW_LIMIT = 500;
const LABEL_MAX = 90;

/** Rule ids of a node's detections, each once, sorted, with "×N" for repeats. */
export function nodeRules(n: ProcessNode, detections: ReadonlyMap<string, Detection>): { text: string; danger: boolean } {
  const counts = new Map<string, number>();
  let danger = false;
  for (const id of n.detection_ids) {
    const d = detections.get(id);
    if (!d) continue;
    counts.set(d.rule_id, (counts.get(d.rule_id) ?? 0) + 1);
    if (isDanger(d.stage)) danger = true;
  }
  const text = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([r, c]) => (c > 1 ? `${r} ×${c}` : r))
    .join(', ');
  return { text, danger };
}

export function nodeLabel(n: ProcessNode): string {
  if (n.stub) return `[${n.name ?? '?'}]`;
  return cut(n.cmdline || n.name || '?', LABEL_MAX);
}

export function nodePid(n: ProcessNode): string {
  const parts = [`${n.stub ? 'pid ' : ''}${n.pid}`];
  if (n.stub) parts.push('(inferred)');
  if (n.generation > 0) parts.push(`(reused pid, generation ${n.generation})`);
  if (n.parent_missing && n.parent_pid !== null) parts.push(`(parent pid ${n.parent_pid} not seen)`);
  return parts.join(' ');
}

/**
 * Rows for the text tree, in tree order, iteratively (no recursion, each node drawn once).
 * Roots from several containers get a "container <id>" heading. At most TREE_ROW_LIMIT rows.
 */
export function treeRows(roots: readonly ProcessNode[], detections: readonly Detection[]): { rows: TreeRow[]; cut: boolean } {
  const byId = new Map(detections.map((d) => [d.detection_id, d]));
  const containers = [...new Set(roots.map((r) => r.container_id ?? ''))];
  const multi = containers.length > 1;
  const rows: TreeRow[] = [];
  const seen = new Set<ProcessNode>();
  let truncated = false;

  for (const c of containers) {
    if (multi) rows.push({ kind: 'container', prefix: '', label: `container ${c || 'unknown'}`, pid: '', rules: '', danger: false, stub: false, nodeId: -1 });
    // stack of [node, prefix for its own line, prefix for its children]
    const stack: [ProcessNode, string, string][] = roots
      .filter((r) => (r.container_id ?? '') === c)
      .reverse()
      .map((r) => [r, '', '']);
    while (stack.length) {
      const [n, own, kids] = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      if (rows.length >= TREE_ROW_LIMIT) {
        truncated = true;
        break;
      }
      const r = nodeRules(n, byId);
      rows.push({ kind: 'node', prefix: own, label: nodeLabel(n), pid: nodePid(n), rules: r.text, danger: r.danger, stub: n.stub, nodeId: n.node_id });
      for (let i = n.children.length - 1; i >= 0; i--) {
        const last = i === n.children.length - 1;
        stack.push([n.children[i]!, `${kids}${last ? '└─ ' : '├─ '}`, `${kids}${last ? '   ' : '│  '}`]);
      }
    }
  }
  return { rows, cut: truncated };
}
