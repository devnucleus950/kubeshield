// POST /api/responses/[id]/undo {reason}: a new undo request for a finished isolation. It
// needs its own approval; its target comes from the isolation, never from the browser.
import { z } from 'zod';
import { json } from '../../../../../lib/http';
import { log } from '../../../../../lib/log';
import { answer, body, enter, requestId, type IdParams } from '../../../../../lib/response-routes';
import { reasonOk } from '../../../../../lib/response-types';
import { createUndo } from '../../../../../lib/responses';

const schema = z.object({ reason: z.string().refine(reasonOk) }).strict();

export async function POST(request: Request, context: IdParams): Promise<Response> {
  const s = await enter(request, 'analyst');
  if (s instanceof Response) return s;
  const id = await requestId(context);
  if (id instanceof Response) return id;
  const parsed = await body(request, schema, 'Send only a reason of 10 to 500 characters');
  if (parsed instanceof Response) return parsed;
  return answer(async () => {
    const made = await createUndo(s.userId, id, parsed.data.reason);
    log.info({ outcome: 'response_requested', request_id: made, kind: 'undo', actor_id: s.userId }, 'response requested');
    return json({ id: made, status: 'planning' }, 201);
  });
}
