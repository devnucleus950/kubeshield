// The ONLY way the web app reads incident data: server-side calls to the read API with
// the key. `server-only` makes the build fail if a client component ever imports this.
//   - every call has a 5 s timeout and is validated with zod before it is returned;
//   - no caching: fetch with cache "no-store", so one person's view is never reused;
//   - errors are mapped to four kinds the pages turn into calm messages:
//       not_found   -> the page's not-found view
//       config      -> 401 from the API: the SERVER's key is wrong. Logged loudly,
//                      shown as "could not load", never as a sign-in problem
//       unavailable -> network error, timeout, 5xx: "try again" message
//       invalid     -> response failed validation (or the API said 400): logged with
//                      the request id, shown as "could not load"
import 'server-only';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { apiSettings } from './config';
import { log } from './log';
import { incidentOrMergedSchema, listSchema, statsSchema, UUID_RE } from './schemas';

export type ApiErrorKind = 'not_found' | 'config' | 'unavailable' | 'invalid';

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    readonly requestId: string,
  ) {
    super(`read API call failed: ${kind}`);
    this.name = 'ApiError';
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  key: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ListQuery {
  status?: 'open' | 'closed';
  min_score?: number;
  limit?: number;
  before?: string;
}

export function createApiClient(opts: ApiClientOptions) {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const doFetch = opts.fetchImpl ?? fetch;

  async function call<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S>> {
    const requestId = randomUUID();
    let res: Response;
    try {
      res = await doFetch(new URL(path, opts.baseUrl), {
        method: 'GET',
        headers: { 'x-api-key': opts.key, 'x-request-id': requestId, accept: 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      const e = err as { name?: string };
      log.warn({ request_id: requestId, path: pathOnly(path), error: e?.name ?? 'Error' }, e?.name === 'TimeoutError' ? 'read API timed out' : 'read API unreachable');
      throw new ApiError('unavailable', requestId);
    }
    if (res.status === 404) throw new ApiError('not_found', requestId);
    if (res.status === 401) {
      log.error(
        { request_id: requestId, path: pathOnly(path), status: 401 },
        'CONFIGURATION ERROR: the read API rejected this server\'s API_READ_KEY. Check API_READ_KEY in the web app\'s environment.',
      );
      throw new ApiError('config', requestId);
    }
    if (res.status >= 500) {
      log.warn({ request_id: requestId, path: pathOnly(path), status: res.status }, 'read API error');
      throw new ApiError('unavailable', requestId);
    }
    if (res.status !== 200) {
      log.error({ request_id: requestId, path: pathOnly(path), status: res.status }, 'read API refused the request');
      throw new ApiError('invalid', requestId);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      log.error({ request_id: requestId, path: pathOnly(path) }, 'read API sent a body that is not JSON');
      throw new ApiError('invalid', requestId);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      log.error(
        { request_id: requestId, path: pathOnly(path), field: issue ? issue.path.join('.').slice(0, 120) : null, problem: issue?.code ?? null },
        'read API response failed validation',
      );
      throw new ApiError('invalid', requestId);
    }
    return parsed.data;
  }

  return {
    stats: () => call('/v1/stats', statsSchema),
    listIncidents: (q: ListQuery = {}) => {
      const params = new URLSearchParams();
      if (q.status) params.set('status', q.status);
      if (q.min_score !== undefined) params.set('min_score', String(q.min_score));
      if (q.limit !== undefined) params.set('limit', String(q.limit));
      if (q.before) params.set('before', q.before);
      const qs = params.toString();
      return call(`/v1/incidents${qs ? `?${qs}` : ''}`, listSchema);
    },
    incident: (id: string) => {
      // Never build a URL from an unchecked id.
      if (!UUID_RE.test(id)) return Promise.reject(new ApiError('not_found', 'none'));
      return call(`/v1/incidents/${id.toLowerCase()}`, incidentOrMergedSchema);
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Paths in logs never carry the query (it can hold a cursor or filters). */
function pathOnly(path: string): string {
  return path.split('?')[0]!.slice(0, 200);
}

let shared: ApiClient | null = null;

/** The app's client, configured from the server environment. */
export function api(): ApiClient {
  if (!shared) {
    const s = apiSettings();
    shared = createApiClient({ baseUrl: s.WEB_API_URL, key: s.API_READ_KEY });
  }
  return shared;
}
