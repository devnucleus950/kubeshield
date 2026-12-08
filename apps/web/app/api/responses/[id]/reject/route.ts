// POST /api/responses/[id]/reject {note}: an admin who did not ask for it, with a reason.
import { z } from 'zod';
import { responseSettings } from '../../../../../lib/config';
import { json } from '../../../../../lib/http';
import { log } from '../../../../../lib/log';
import { answer, body, enter, requestId, type IdParams } from '../../../../../lib/response-routes';
import { characters, REASON_MAX } from '../../../../../lib/response-types';
import { reject } from '../../../../../lib/responses';

const schema = z.object({ note: z.string().refine((n) => n.trim() !== '' && characters(n) <= REASON_MAX && !n.includes('\u0000')) }).strict();

export async function POST(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'admin');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  const parsed = await body(request, schema, 'Give a note of up to 500 characters saying why');
  if (parsed instanceof Response) return parsed;
  return answer(async () => {
    await reject(s.userId, id, parsed.data.note, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
    log.info({ outcome: 'response_rejected', request_id: id, actor_id: s.userId }, 'response rejected');
    return json({ ok: true, status: 'rejected' });
  });
}
