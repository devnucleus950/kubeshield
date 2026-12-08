import 'server-only';
// What every response route does first, in this order: the Origin (state changes), the
// session, the role (too low: 404, as with the admin routes), then the input.
import type { z } from 'zod';
import { apiSession } from './auth/guard';
import { requireRole, type Role } from './auth/roles';
import type { Session } from './auth/session';
import { webConfig } from './config';
import { errorJson } from './http';
import { log } from './log';
import { isSameOrigin } from './origin';
import { ResponseError } from './responses';
import { UUID_RE } from './schemas';

export async function enter(request: Request, min: Role): Promise<Session | Response> {
  if (request.method !== 'GET' && !isSameOrigin(request.headers.get('origin'), webConfig().WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  const s = await apiSession(request);
  if (s instanceof Response) return s;
  if (!requireRole(s, min)) return errorJson(404, 'not_found', 'Not found');
  return s;
}

/** A strict body: unknown keys are refused. An empty body counts as {}. */
export async function body<S extends z.ZodType>(request: Request, schema: S, problem: string): Promise<{ data: z.infer<S> } | Response> {
  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > 8192) return errorJson(400, 'bad_request', problem);
    raw = text === '' ? {} : JSON.parse(text);
  } catch {
    return errorJson(400, 'bad_request', problem);
  }
  const r = schema.safeParse(raw);
  return r.success ? { data: r.data } : errorJson(400, 'bad_request', problem);
}

export interface IdParams {
  params: Promise<{ id: string }>;
}

export async function requestId(context: IdParams): Promise<string | Response> {
  const { id } = await context.params;
  return UUID_RE.test(id) ? id.toLowerCase() : errorJson(404, 'not_found', 'Not found');
}

/** Refusals become their status; anything else a plain 500 that shows nothing. */
export async function answer(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ResponseError) return errorJson(err.status, err.code, err.message);
    const e = err as { name?: string; code?: string };
    log.error({ error: e.name ?? 'Error', code: e.code ?? null }, 'response route failed');
    return errorJson(500, 'internal', 'Something went wrong');
  }
}
