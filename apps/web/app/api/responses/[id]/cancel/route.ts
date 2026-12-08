// POST /api/responses/[id]/cancel: the person who asked, while it is still waiting.
import { z } from 'zod';
import { responseSettings } from '../../../../../lib/config';
import { json } from '../../../../../lib/http';
import { log } from '../../../../../lib/log';
import { answer, body, enter, requestId, type IdParams } from '../../../../../lib/response-routes';
import { cancel } from '../../../../../lib/responses';

export async function POST(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'analyst');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  const parsed = await body(request, z.object({}).strict(), 'This takes no body');
  if (parsed instanceof Response) return parsed;
  return answer(async () => {
    await cancel(s.userId, id, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
    log.info({ outcome: 'response_cancelled', request_id: id, actor_id: s.userId }, 'response cancelled');
    return json({ ok: true, status: 'cancelled' });
  });
}
