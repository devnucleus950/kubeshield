// POST /api/responses {incidentId, kind: "alert" | "isolate", reason}   analyst, admin
//   The browser never picks the target: the server reads the incident from the read API and
//   copies its namespace, pod and pod UID. Any other key is refused.
// GET  /api/responses?status=&incident=&before=                          everyone signed in
import { z } from 'zod';
import { api, ApiError } from '../../../lib/api-client';
import { responseSettings } from '../../../lib/config';
import { errorJson, json } from '../../../lib/http';
import { log } from '../../../lib/log';
import { answer, body, enter } from '../../../lib/response-routes';
import { reasonOk, RESPONSE_STATUSES } from '../../../lib/response-types';
import { awaitingCount, createRequest, listRequests, parseCursor, responderState, signature } from '../../../lib/responses';
import { UUID_RE } from '../../../lib/schemas';

const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const POD = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

const create = z
  .object({
    incidentId: z.string().regex(UUID_RE),
    kind: z.enum(['alert', 'isolate']),
    reason: z.string().refine(reasonOk),
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const s = await enter(request, 'analyst');
  if (s instanceof Response) return s;
  const parsed = await body(request, create, 'Send only incidentId, kind (alert or isolate) and a reason of 10 to 500 characters');
  if (parsed instanceof Response) return parsed;
  const { incidentId, kind, reason } = parsed.data;
  return answer(async () => {
    let incident;
    try {
      incident = await api().incident(incidentId);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      return err.kind === 'not_found' ? errorJson(404, 'not_found', 'Not found') : errorJson(503, 'unavailable', 'Could not read the incident right now');
    }
    if ('merged_into' in incident) return errorJson(409, 'merged', 'This incident was merged into another one; open that one');
    const { namespace, pod, pod_uid: podUid } = incident;
    if (!namespace || !pod || !podUid || !NAMESPACE.test(namespace) || !POD.test(pod) || pod.length > 253) {
      return errorJson(409, 'no_target', 'This incident names no pod that KubeShield can act on');
    }
    const id = await createRequest(s.userId, { kind, incidentId: incident.id.toLowerCase(), namespace, pod, podUid, reason });
    log.info({ outcome: 'response_requested', request_id: id, kind, actor_id: s.userId }, 'response requested');
    return json({ id, status: 'planning' }, 201);
  });
}

export async function GET(request: Request): Promise<Response> {
  const s = await enter(request, 'viewer');
  if (s instanceof Response) return s;
  const params = new URL(request.url).searchParams;
  const query: Record<string, string> = {};
  for (const [k, v] of params) {
    if (k in query || !['status', 'incident', 'before'].includes(k)) return errorJson(400, 'bad_request', 'Allowed: status, incident, before (each once)');
    query[k] = v;
  }
  const parsed = z
    .object({
      status: z.enum(RESPONSE_STATUSES).optional(),
      incident: z.string().regex(UUID_RE).optional(),
      before: z.string().refine((v) => parseCursor(v) !== null).optional(),
    })
    .strict()
    .safeParse(query);
  if (!parsed.success) return errorJson(400, 'bad_request', 'One of the filters is not valid');
  return answer(async () => {
    const ttl = responseSettings().RESPONSE_REQUEST_TTL_MINUTES;
    const [list, responder, awaiting] = await Promise.all([listRequests(parsed.data, ttl), responderState(), awaitingCount(ttl)]);
    // The list page shows the waiting requests too, whatever page or filter is shown.
    const waiting = parsed.data.status || parsed.data.incident || parsed.data.before ? [] : (await listRequests({ status: 'awaiting_approval' }, ttl)).items;
    return json({ ...list, responder, awaiting, signature: signature([...waiting, ...list.items], `${responder.state}/${awaiting}`) });
  });
}
