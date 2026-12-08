// GET /api/responses/[id]: the request, its plan, dry run, result and trail (everyone
// signed in).
import { responseSettings } from '../../../../lib/config';
import { errorJson, json } from '../../../../lib/http';
import { answer, enter, requestId, type IdParams } from '../../../../lib/response-routes';
import { getRequest, responderState, signature, trail } from '../../../../lib/responses';

export async function GET(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'viewer');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  return answer(async () => {
    const found = await getRequest(id, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
    if (!found) return errorJson(404, 'not_found', 'Not found');
    const [rows, responder] = await Promise.all([trail(id), responderState()]);
    return json({ request: found, trail: rows, responder, signature: signature([found], `${responder.state}/${rows.length}/${found.live_undo?.status ?? ''}`) });
  });
}
