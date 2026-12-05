// GET /healthz, GET /v1/incidents, GET /v1/incidents/:id, GET /v1/stats. Every query parameter
// goes through a strict zod schema (unknown or repeated parameters are 400), and
// every SQL statement is parameterised. The pool connects as ks_api (SELECT only).
import { Router, type Request } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { DEFAULT_LIMIT } from './config.js';
import { HttpError } from './errors.js';
import {
  decodeCursor,
  encodeCursor,
  incidentDetail,
  listItem,
  type DetailRow,
  type DetectionRow,
  type FactorRow,
  type ListRow,
  type ProcessRow,
  type StatsRow,
  statsBody,
} from './serialize.js';

export interface RouteDeps {
  pool: Pick<pg.Pool, 'query'>;
  maxLimit: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A Kubernetes namespace is a DNS label: lowercase letters, digits and '-', at most 63.
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function listQuerySchema(maxLimit: number) {
  return z
    .object({
      status: z.enum(['open', 'closed']).optional(),
      namespace: z.string().regex(NAMESPACE, 'must be a Kubernetes namespace name').optional(),
      min_score: z
        .string()
        .regex(/^\d{1,3}$/, 'must be a whole number from 0 to 100')
        .transform(Number)
        .refine((n) => n <= 100, 'must be a whole number from 0 to 100')
        .optional(),
      // Too large is not an error: it is clamped to API_MAX_LIMIT.
      limit: z
        .string()
        .regex(/^\d{1,9}$/, 'must be a whole number of at least 1')
        .transform(Number)
        .refine((n) => n >= 1, 'must be a whole number of at least 1')
        .transform((n) => Math.min(n, maxLimit))
        .optional(),
      before: z
        .string()
        .max(80)
        .transform((s, ctx) => {
          const c = decodeCursor(s);
          if (!c) {
            ctx.addIssue({ code: 'custom', message: 'must be the next_before value of a previous page' });
            return z.NEVER;
          }
          return c;
        })
        .optional(),
    })
    .strict();
}

function badRequest(error: z.ZodError): HttpError {
  const first = error.issues[0]!;
  const where = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  // Unknown keys come back as one "unrecognized_keys" issue: name them. Values are
  // never echoed (they may be anything), only parameter names and the rule broken.
  const message = first.code === 'unrecognized_keys' ? `unknown query parameter(s): ${first.keys.join(', ')}` : `${where}${first.message}`;
  return new HttpError(400, 'bad_request', message.slice(0, 200));
}

export function healthRouter(): Router {
  const r = Router();
  // No key needed and nothing revealed: not even whether the database is up.
  r.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  return r;
}

export function incidentsRouter(deps: RouteDeps): Router {
  const r = Router();
  const schema = listQuerySchema(deps.maxLimit);

  r.get('/v1/incidents', async (req, res) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest(parsed.error);
    const q = parsed.data;
    const limit = q.limit ?? Math.min(DEFAULT_LIMIT, deps.maxLimit);

    const where = ['merged_into IS NULL'];
    const values: unknown[] = [];
    const add = (sql: (n: number) => string, ...v: unknown[]) => {
      values.push(...v);
      where.push(sql(values.length - v.length + 1));
    };
    if (q.status) add((n) => `status = $${n}`, q.status);
    if (q.namespace) add((n) => `namespace = $${n}`, q.namespace);
    if (q.min_score !== undefined) add((n) => `risk_score >= $${n}`, q.min_score);
    if (q.before) add((n) => `(last_event_time, id) < ($${n}::timestamptz, $${n + 1}::uuid)`, q.before.time, q.before.id);
    values.push(limit + 1); // one extra row says whether another page exists

    const { rows } = await deps.pool.query<ListRow>(
      `SELECT id, status, risk_score, risk_band, title, summary, namespace, pod_name, stages, detection_count,
              first_event_time, last_event_time, previous_incident_id
         FROM incidents
        WHERE ${where.join(' AND ')}
        ORDER BY last_event_time DESC, id DESC
        LIMIT $${values.length}`,
      values,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    res.json({
      items: page.map(listItem),
      limit,
      next_before: rows.length > limit && last ? encodeCursor(last.last_event_time, last.id) : null,
    });
  });

  // The four tiles of the web app's incidents page, plus the total. Merged incidents
  // (pointers to the incident they were merged into) are left out of every count.
  r.get('/v1/stats', async (req, res) => {
    if (Object.keys(req.query as object).length > 0) throw new HttpError(400, 'bad_request', 'this endpoint takes no query parameters');
    const { rows } = await deps.pool.query<StatsRow>(
      `SELECT count(*) FILTER (WHERE status = 'open')::int    AS open_incidents,
              count(*) FILTER (WHERE risk_band = 'critical')::int AS critical_incidents,
              count(DISTINCT pod_uid)::int                    AS pods_involved,
              coalesce(sum(detection_count), 0)::int          AS detections_grouped,
              count(*)::int                                   AS incidents_total,
              now()                                           AS as_of
         FROM incidents
        WHERE merged_into IS NULL`,
    );
    res.json(statsBody(rows[0]!));
  });

  r.get('/v1/incidents/:id', async (req: Request<{ id: string }>, res) => {
    if (Object.keys(req.query as object).length > 0) throw new HttpError(400, 'bad_request', 'this endpoint takes no query parameters');
    const id = req.params.id;
    if (!UUID.test(id)) throw new HttpError(400, 'bad_request', 'id: must be a UUID');
    const lower = id.toLowerCase();

    const { rows } = await deps.pool.query<DetailRow & { merged_into: string | null }>(
      `SELECT id, scope, status, pod_uid, namespace, pod_name, workload_kind, workload_name, first_event_time, last_event_time,
              first_detection_id, detection_count, dropped_count, stages, peak_score, risk_score, risk_band, title, summary,
              explanation, tree_truncated, previous_incident_id, reopen_count, logic_version, created_at, updated_at, closed_at,
              merged_into
         FROM incidents WHERE id = $1`,
      [lower],
    );
    const inc = rows[0];
    if (!inc) throw new HttpError(404, 'not_found', 'Not found');
    // A merged incident is a pointer and nothing else.
    if (inc.merged_into) {
      res.json({ id: inc.id, merged_into: inc.merged_into });
      return;
    }
    const factors = await deps.pool.query<FactorRow>(
      'SELECT position, factor_key, label, points, detail FROM incident_risk_factors WHERE incident_id = $1 ORDER BY position',
      [lower],
    );
    const detections = await deps.pool.query<DetectionRow>(
      `SELECT d.detection_id, d.rule_id, d.stage, d.score_final, d.severity, e.occurred_at
         FROM incident_detections l
         JOIN detections d ON d.detection_id = l.detection_id
         JOIN events e ON e.event_id = d.event_id
        WHERE l.incident_id = $1
        ORDER BY e.occurred_at, d.detection_id`,
      [lower],
    );
    const processes = await deps.pool.query<ProcessRow>(
      `SELECT node_id, container_id, pid, generation, parent_node_id, parent_pid, parent_missing, stub, is_root, name, parent_name,
              exe_path, cmdline, first_seen, last_seen, detection_count, detection_ids::text[] AS detection_ids
         FROM incident_processes WHERE incident_id = $1 ORDER BY node_id`,
      [lower],
    );
    res.json(incidentDetail(inc, factors.rows, detections.rows, processes.rows));
  });

  return r;
}
