// A stand-in for the read API client in page and component tests, serving fixtures taken
// from the real API (the simulated kill-chain incidents of the dev database).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ApiError, type ApiClient, type ListQuery } from '../../lib/api-client';
import { incidentSchema, listSchema, statsSchema, type Incident, type IncidentList, type Stats } from '../../lib/schemas';

// vitest runs from the repository root; import.meta.url is not a file URL under jsdom.
const load = (name: string): unknown => JSON.parse(readFileSync(path.resolve(process.cwd(), 'apps/web/tests/fixtures', `${name}.json`), 'utf8'));

export const fixtures = {
  stats: statsSchema.parse(load('stats')) as Stats,
  list: listSchema.parse(load('list')) as IncidentList,
  killChain: incidentSchema.parse(load('kill-chain')) as Incident,
};

export const fakeState = { fail: null as null | 'unavailable' | 'invalid' | 'config' };

export const fakeApi: ApiClient = {
  async stats() {
    if (fakeState.fail) throw new ApiError(fakeState.fail, 'test');
    return fixtures.stats;
  },
  async listIncidents(q: ListQuery = {}) {
    if (fakeState.fail) throw new ApiError(fakeState.fail, 'test');
    const items = fixtures.list.items.filter((i) => (!q.status || i.status === q.status) && (q.min_score === undefined || i.risk_score >= q.min_score));
    return { items, limit: q.limit ?? 50, next_before: null };
  },
  async incident(id: string) {
    if (fakeState.fail) throw new ApiError(fakeState.fail, 'test');
    if (id.toLowerCase() === fixtures.killChain.id) return fixtures.killChain;
    if (id.toLowerCase() === 'aaaaaaaa-0000-4000-8000-000000000001') return { id, merged_into: fixtures.killChain.id };
    throw new ApiError('not_found', 'test');
  },
};
