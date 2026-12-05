// GET /api/incidents?status=open|closed&min_score=N: what the incidents page polls.
// Any signed-in user (checked here, not only in proxy.ts). The server calls the read API
// with the key; the browser gets only the fields the list shows, plus the four tiles
// and a signature the poller compares. Errors become one calm 503 message.
import { z } from 'zod';
import { api, ApiError } from '../../../lib/api-client';
import { apiSession } from '../../../lib/auth/guard';
import { errorJson, json } from '../../../lib/http';
import { LIST_LIMIT, listSignature } from '../../../lib/list-query';

const query = z
  .object({
    status: z.enum(['open', 'closed']).optional(),
    min_score: z
      .string()
      .regex(/^\d{1,3}$/)
      .transform(Number)
      .refine((n) => n <= 100)
      .optional(),
  })
  .strict();

export async function GET(request: Request): Promise<Response> {
  const session = await apiSession(request);
  if (session instanceof Response) return session;
  const url = new URL(request.url);
  const params: Record<string, string> = {};
  for (const [k, v] of url.searchParams) {
    if (k in params) return errorJson(400, 'bad_request', `repeated query parameter: ${k.slice(0, 40)}`);
    params[k] = v;
  }
  const parsed = query.safeParse(params);
  if (!parsed.success) return errorJson(400, 'bad_request', 'Allowed filters: status=open|closed, min_score=0..100');
  try {
    const [stats, list] = await Promise.all([api().stats(), api().listIncidents({ ...parsed.data, limit: LIST_LIMIT })]);
    const items = list.items.map((i) => ({
      id: i.id,
      status: i.status,
      risk_score: i.risk_score,
      risk_band: i.risk_band,
      namespace: i.namespace,
      pod: i.pod,
      stages: i.stages,
      detection_count: i.detection_count,
      last_event_time: i.last_event_time,
      previous_incident_id: i.previous_incident_id,
    }));
    return json({ items, stats, signature: listSignature(list.items, stats) });
  } catch (err) {
    if (err instanceof ApiError) return errorJson(503, 'unavailable', 'Could not load this right now');
    throw err;
  }
}
