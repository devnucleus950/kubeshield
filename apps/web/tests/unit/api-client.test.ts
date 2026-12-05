// The server-side API client with a fake fetch: success, 401, 404, 5xx, timeout,
// network error and malformed responses. The key is sent only in x-api-key and is
// never written to a log line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../../lib/api-client';

const KEY = 'c3'.repeat(32);
const BASE = 'http://127.0.0.1:4100';
const STATS = { open_incidents: 0, critical_incidents: 5, pods_involved: 4, detections_grouped: 36, incidents_total: 5, as_of: '2026-12-05T08:30:00.000Z' };

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => void logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a) => void logs.push(a.join(' ')));
});
afterEach(() => vi.restoreAllMocks());

const reply = (status: number, body: unknown, raw = false) => async () =>
  new Response(raw ? (body as string) : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function kindOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return (e as ApiError).kind;
  }
}

describe('api client', () => {
  it('success: validated data, key in the header, no-store, a request id', async () => {
    const fetchImpl = vi.fn(reply(200, { ...STATS, extra_field: 'dropped' }));
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl });
    const s = await c.stats();
    expect(s).toEqual(STATS); // unknown fields are stripped
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(`${BASE}/v1/stats`);
    const h = init.headers as Record<string, string>;
    expect(h['x-api-key']).toBe(KEY);
    expect(h['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(init.cache).toBe('no-store');
    expect(init.method).toBe('GET');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('list filters become query parameters', async () => {
    const fetchImpl = vi.fn(reply(200, { items: [], limit: 50, next_before: null }));
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl });
    await c.listIncidents({ status: 'open', min_score: 50 });
    expect(String((fetchImpl.mock.calls[0] as unknown as [URL])[0])).toBe(`${BASE}/v1/incidents?status=open&min_score=50`);
  });

  it('404 -> not_found', async () => {
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: reply(404, { error: { code: 'not_found', message: 'Not found' } }) });
    expect(await kindOf(c.incident('2052edc6-5a2e-4a6b-8e57-ed48abb7717e'))).toBe('not_found');
  });

  it('an id that is not a uuid never reaches the API', async () => {
    const fetchImpl = vi.fn(reply(200, {}));
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl });
    expect(await kindOf(c.incident('../v1/stats'))).toBe('not_found');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('401 -> config, logged loudly as a configuration error, without the key', async () => {
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: reply(401, { error: { code: 'unauthorized', message: 'Missing or invalid API key' } }) });
    expect(await kindOf(c.stats())).toBe('config');
    expect(logs.join('\n')).toMatch(/CONFIGURATION ERROR.*API_READ_KEY/);
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('5xx and network errors -> unavailable', async () => {
    expect(await kindOf(createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: reply(500, {}) }).stats())).toBe('unavailable');
    const down = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: async () => Promise.reject(new TypeError('fetch failed')) });
    expect(await kindOf(down.stats())).toBe('unavailable');
  });

  it('timeout -> unavailable after timeoutMs', async () => {
    const hang = (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_r, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const c = createApiClient({ baseUrl: BASE, key: KEY, timeoutMs: 50, fetchImpl: hang as typeof fetch });
    const t0 = Date.now();
    expect(await kindOf(c.stats())).toBe('unavailable');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(logs.join('\n')).toMatch(/timed out/);
  });

  it('malformed responses -> invalid, logged with a request id and no data', async () => {
    const bad = [
      reply(200, { ...STATS, open_incidents: -1 }),
      reply(200, { ...STATS, as_of: 'yesterday' }),
      reply(200, { open_incidents: 0 }),
      reply(200, 'not json <script>', true),
      reply(400, { error: { code: 'bad_request', message: 'x' } }),
    ];
    for (const f of bad) {
      logs = [];
      expect(await kindOf(createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: f }).stats())).toBe('invalid');
      expect(logs.join('\n')).toMatch(/"request_id":"[0-9a-f-]{36}"/);
      expect(logs.join('\n')).not.toMatch(/script|yesterday/);
    }
  });

  it('a merged incident comes back as a pointer', async () => {
    const ptr = { id: '2052edc6-5a2e-4a6b-8e57-ed48abb7717e', merged_into: 'd52fd2e3-4d53-4966-85b6-a64154d00022' };
    const c = createApiClient({ baseUrl: BASE, key: KEY, fetchImpl: reply(200, ptr) });
    expect(await c.incident(ptr.id)).toEqual(ptr);
  });
});
