// GET /api/responses/[id]: the request, its plan, dry run, result and trail (everyone
// signed in).
import { responseSettings } from '../../../../lib/config';
import { errorJson, json } from '../../../../lib/http';
import { answer, enter, requestId, type IdParams } from '../../../../lib/response-routes';
import { detailView } from '../../../../lib/responses';

export async function GET(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'viewer');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  return answer(async () => {
    const view = await detailView(id, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
    return view ? json(view) : errorJson(404, 'not_found', 'Not found');
  });
}
