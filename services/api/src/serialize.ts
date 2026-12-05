// Pure shaping of database rows into API responses. No database, no clock.
//
// Text that came from inside a monitored container and is stored raw as evidence
// (process names, executable paths, command lines in the tree) goes through the
// Phase 3 sanitiser here and is cut to a fixed size. The explanation, title and
// summary were sanitised when they were written and are returned exactly as stored.
// Consumers must still treat every string as plain text, never as HTML.
import { sanitize } from '@kubeshield/correlation';

export const CMDLINE_MAX = 1024;
export const NAME_MAX = 200;

// ------------------------------------------------------------------ cursor --

const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** "2026-01-15T14:02:26.000Z_<incident id>": the last_event_time and id of the last item seen. */
export function encodeCursor(lastEventTime: Date, id: string): string {
  return `${lastEventTime.toISOString()}_${id}`;
}

export function decodeCursor(text: string): { time: string; id: string } | null {
  const m = CURSOR.exec(text);
  if (!m) return null;
  const ms = Date.parse(m[1]!);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== m[1]) return null; // rejects 2026-02-31 and the like
  return { time: m[1]!, id: m[2]! };
}

// -------------------------------------------------------------------- list --

export interface ListRow {
  id: string;
  status: string;
  risk_score: number;
  risk_band: string;
  title: string;
  summary: string;
  namespace: string | null;
  pod_name: string | null;
  stages: string[];
  detection_count: number;
  first_event_time: Date;
  last_event_time: Date;
  previous_incident_id: string | null;
}

export function listItem(r: ListRow) {
  return {
    id: r.id,
    status: r.status,
    risk_score: r.risk_score,
    risk_band: r.risk_band,
    title: r.title,
    summary: r.summary,
    namespace: r.namespace,
    pod: r.pod_name,
    stages: r.stages,
    detection_count: r.detection_count,
    first_event_time: r.first_event_time.toISOString(),
    last_event_time: r.last_event_time.toISOString(),
    previous_incident_id: r.previous_incident_id,
  };
}

// ------------------------------------------------------------------- stats --

export interface StatsRow {
  open_incidents: number;
  critical_incidents: number;
  pods_involved: number;
  detections_grouped: number;
  incidents_total: number;
  as_of: Date;
}

export function statsBody(r: StatsRow) {
  return {
    open_incidents: r.open_incidents,
    critical_incidents: r.critical_incidents,
    pods_involved: r.pods_involved,
    detections_grouped: r.detections_grouped,
    incidents_total: r.incidents_total,
    as_of: r.as_of.toISOString(),
  };
}

// -------------------------------------------------------------------- tree --

export interface ProcessRow {
  node_id: number;
  container_id: string | null;
  pid: number;
  generation: number;
  parent_node_id: number | null;
  parent_pid: number | null;
  parent_missing: boolean;
  stub: boolean;
  is_root: boolean;
  name: string | null;
  parent_name: string | null;
  exe_path: string | null;
  cmdline: string | null;
  first_seen: Date;
  last_seen: Date;
  detection_count: number;
  detection_ids: string[];
}

export interface ApiNode {
  node_id: number;
  container_id: string | null;
  pid: number;
  generation: number;
  parent_pid: number | null;
  parent_missing: boolean;
  stub: boolean;
  name: string | null;
  parent_name: string | null;
  exe_path: string | null;
  cmdline: string | null;
  first_seen: string;
  last_seen: string;
  detection_count: number;
  detection_ids: string[];
  children: ApiNode[];
}

const clean = (v: string | null, max: number) => (v === null ? null : sanitize(v, max));

const byFirstSeen = (a: ProcessRow, b: ProcessRow) =>
  a.first_seen.getTime() - b.first_seen.getTime() || a.pid - b.pid || a.generation - b.generation || a.node_id - b.node_id;

/**
 * Nests the stored rows: children sorted by first_seen, then pid. A node whose
 * parent is not among the rows (a root, or a parent cut by the 500-node cap) is a
 * top-level root. Built without recursion; every row appears exactly once.
 */
export function nestTree(rows: readonly ProcessRow[]): ApiNode[] {
  const sorted = [...rows].sort(byFirstSeen);
  const nodes = new Map<number, ApiNode>();
  for (const r of sorted) {
    nodes.set(r.node_id, {
      node_id: r.node_id,
      container_id: clean(r.container_id, 64),
      pid: r.pid,
      generation: r.generation,
      parent_pid: r.parent_pid,
      parent_missing: r.parent_missing,
      stub: r.stub,
      name: clean(r.name, NAME_MAX),
      parent_name: clean(r.parent_name, NAME_MAX),
      exe_path: clean(r.exe_path, NAME_MAX),
      cmdline: clean(r.cmdline, CMDLINE_MAX),
      first_seen: r.first_seen.toISOString(),
      last_seen: r.last_seen.toISOString(),
      detection_count: r.detection_count,
      detection_ids: [...r.detection_ids].sort(),
      children: [],
    });
  }
  // Attach a child only if that cannot make a cycle (stored trees never have one).
  const parentOf = new Map<number, number>();
  const createsCycle = (child: number, parent: number) => {
    for (let p: number | undefined = parent, steps = 0; p !== undefined && steps <= rows.length; p = parentOf.get(p), steps++) {
      if (p === child) return true;
    }
    return false;
  };
  const roots: ApiNode[] = [];
  for (const r of sorted) {
    const node = nodes.get(r.node_id)!;
    const parent = r.parent_node_id === null ? undefined : nodes.get(r.parent_node_id);
    if (parent && !createsCycle(r.node_id, r.parent_node_id!)) {
      parentOf.set(r.node_id, r.parent_node_id!);
      parent.children.push(node);
    } else roots.push(node);
  }
  return roots;
}

// ------------------------------------------------------------------ detail --

export interface DetailRow {
  id: string;
  scope: string;
  status: string;
  pod_uid: string;
  namespace: string | null;
  pod_name: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  first_event_time: Date;
  last_event_time: Date;
  first_detection_id: string;
  detection_count: number;
  dropped_count: number;
  stages: string[];
  peak_score: number;
  risk_score: number;
  risk_band: string;
  title: string;
  summary: string;
  explanation: unknown;
  tree_truncated: boolean;
  previous_incident_id: string | null;
  reopen_count: number;
  logic_version: string;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
}

export interface FactorRow {
  position: number;
  factor_key: string;
  label: string;
  points: number;
  detail: unknown;
}

export interface DetectionRow {
  detection_id: string;
  rule_id: string;
  stage: string;
  score_final: number;
  severity: string;
  occurred_at: Date;
}

export function incidentDetail(i: DetailRow, factors: readonly FactorRow[], detections: readonly DetectionRow[], processes: readonly ProcessRow[]) {
  return {
    id: i.id,
    scope: i.scope,
    status: i.status,
    pod_uid: i.pod_uid,
    namespace: i.namespace,
    pod: i.pod_name,
    workload_kind: i.workload_kind,
    workload_name: i.workload_name,
    first_event_time: i.first_event_time.toISOString(),
    last_event_time: i.last_event_time.toISOString(),
    first_detection_id: i.first_detection_id,
    detection_count: i.detection_count,
    dropped_count: i.dropped_count,
    stages: i.stages,
    peak_score: i.peak_score,
    risk_score: i.risk_score,
    risk_band: i.risk_band,
    title: i.title,
    summary: i.summary,
    explanation: i.explanation,
    risk_factors: factors.map((f) => ({ position: f.position, key: f.factor_key, label: f.label, points: f.points, detail: f.detail })),
    detections: detections.map((d) => ({
      detection_id: d.detection_id,
      rule_id: d.rule_id,
      stage: d.stage,
      score: d.score_final,
      severity: d.severity,
      event_time: d.occurred_at.toISOString(),
    })),
    process_tree: { truncated: i.tree_truncated, roots: nestTree(processes) },
    previous_incident_id: i.previous_incident_id,
    reopen_count: i.reopen_count,
    logic_version: i.logic_version,
    created_at: i.created_at.toISOString(),
    updated_at: i.updated_at.toISOString(),
    closed_at: i.closed_at ? i.closed_at.toISOString() : null,
  };
}
