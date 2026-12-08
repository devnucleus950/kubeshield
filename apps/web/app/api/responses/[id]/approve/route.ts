// POST /api/responses/[id]/approve {confirm}: an admin who did not ask for it. For isolate
// and undo, `confirm` must be the pod name; the server checks it again.
import { z } from 'zod';
import { responseSettings } from '../../../../../lib/config';
import { json } from '../../../../../lib/http';
import { log } from '../../../../../lib/log';
import { answer, body, enter, requestId, type IdParams } from '../../../../../lib/response-routes';
import { approve } from '../../../../../lib/responses';

const schema = z.object({ confirm: z.string().max(253).optional() }).strict();

export async function POST(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'admin');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  const parsed = await body(request, schema, 'Send only confirm, the pod name');
  if (parsed instanceof Response) return parsed;
  return answer(async () => {
    await approve(s.userId, id, parsed.data.confirm, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
    log.info({ outcome: 'response_approved', request_id: id, actor_id: s.userId }, 'response approved');
    return json({ ok: true, status: 'approved' });
  });
}
