// zod schemas for every read API response the web app renders. A response that does
// not match fails loudly (logged with a request id) instead of rendering half-right.
// Objects use zod's default "strip" mode: fields the app does not know are dropped
// before anything is rendered, so only known fields can ever reach the browser.
import { z } from 'zod';

const isoTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/, 'ISO time');
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'uuid');
const count = z.number().int().min(0);
const score = z.number().int().min(0).max(100);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const statsSchema = z.object({
  open_incidents: count,
  critical_incidents: count,
  pods_involved: count,
  detections_grouped: count,
  incidents_total: count,
  as_of: isoTime,
});
export type Stats = z.infer<typeof statsSchema>;

export const listItemSchema = z.object({
  id: uuid,
  status: z.enum(['open', 'closed']),
  risk_score: score,
  risk_band: z.string().max(40),
  title: z.string(),
  summary: z.string(),
  namespace: z.string().nullable(),
  pod: z.string().nullable(),
  stages: z.array(z.string().max(60)),
  detection_count: count,
  first_event_time: isoTime,
  last_event_time: isoTime,
  previous_incident_id: uuid.nullable(),
});
export type ListItem = z.infer<typeof listItemSchema>;

export const listSchema = z.object({
  items: z.array(listItemSchema),
  limit: z.number().int().positive(),
  next_before: z.string().nullable(),
});
export type IncidentList = z.infer<typeof listSchema>;

export const timelineEntrySchema = z.object({
  date: z.string(),
  time: z.string().regex(/^\d{2}:\d{2}:\d{2}$/),
  stage: z.string(),
  rule_id: z.string(),
  rule_name: z.string(),
  fact: z.string(),
  count: z.number().int().positive(),
});
export type TimelineEntry = z.infer<typeof timelineEntrySchema>;

export const explanationSchema = z.object({
  title: z.string(),
  headline: z.string(),
  summary: z.string(),
  timeline: z.array(timelineEntrySchema),
  why_it_matters: z.array(z.string()),
  what_to_check: z.array(z.string()),
  limits: z.array(z.string()),
});
export type Explanation = z.infer<typeof explanationSchema>;

export const riskFactorSchema = z.object({
  position: z.number().int(),
  key: z.enum(['base', 'stage_spread', 'progression', 'repeat', 'posture', 'clamp']),
  label: z.string(),
  points: z.number().int(),
  detail: z.record(z.string(), z.unknown()),
});
export type RiskFactor = z.infer<typeof riskFactorSchema>;

export const detectionSchema = z.object({
  detection_id: uuid,
  rule_id: z.string().max(40),
  stage: z.string().max(60),
  score: score,
  severity: z.string().max(20),
  event_time: isoTime,
});
export type Detection = z.infer<typeof detectionSchema>;

export interface ProcessNode {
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
  children: ProcessNode[];
}

export const processNodeSchema: z.ZodType<ProcessNode> = z.lazy(() =>
  z.object({
    node_id: z.number().int(),
    container_id: z.string().nullable(),
    pid: z.number().int(),
    generation: z.number().int().min(0),
    parent_pid: z.number().int().nullable(),
    parent_missing: z.boolean(),
    stub: z.boolean(),
    name: z.string().nullable(),
    parent_name: z.string().nullable(),
    exe_path: z.string().nullable(),
    cmdline: z.string().nullable(),
    first_seen: isoTime,
    last_seen: isoTime,
    detection_count: count,
    detection_ids: z.array(uuid),
    children: z.array(processNodeSchema),
  }),
);

export const incidentSchema = z.object({
  id: uuid,
  status: z.enum(['open', 'closed']),
  // The pod's UID: a response acts on this pod only, never on a later one with its name.
  pod_uid: z.string().max(64),
  namespace: z.string().nullable(),
  pod: z.string().nullable(),
  workload_kind: z.string().nullable(),
  workload_name: z.string().nullable(),
  first_event_time: isoTime,
  last_event_time: isoTime,
  detection_count: count,
  dropped_count: count,
  stages: z.array(z.string()),
  peak_score: score,
  risk_score: score,
  risk_band: z.string().max(40),
  title: z.string(),
  summary: z.string(),
  explanation: explanationSchema,
  risk_factors: z.array(riskFactorSchema),
  detections: z.array(detectionSchema),
  process_tree: z.object({ truncated: z.boolean(), roots: z.array(processNodeSchema) }),
  previous_incident_id: uuid.nullable(),
  reopen_count: count,
});
export type Incident = z.infer<typeof incidentSchema>;

/** The detail endpoint returns either a full incident or a pointer for a merged one. */
export const mergedSchema = z.object({ id: uuid, merged_into: uuid }).strict();
export type MergedPointer = z.infer<typeof mergedSchema>;
export const incidentOrMergedSchema = z.union([mergedSchema, incidentSchema]);
