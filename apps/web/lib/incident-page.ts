// Loading one incident for a page (story and graph): an id that is not a UUID, or that the
// API does not know, ends in notFound(); a merged incident and an API failure are returned
// for the page to show calmly.
import 'server-only';
import { notFound } from 'next/navigation';
import { api, ApiError } from './api-client';
import { UUID_RE, type Incident } from './schemas';

export type Loaded = { kind: 'ok'; incident: Incident } | { kind: 'merged'; id: string; into: string } | { kind: 'error'; id: string; requestId: string };

export async function loadIncident(raw: string): Promise<Loaded> {
  if (!UUID_RE.test(raw)) notFound();
  const id = raw.toLowerCase();
  try {
    const d = await api().incident(id);
    return 'merged_into' in d ? { kind: 'merged', id, into: d.merged_into } : { kind: 'ok', incident: d };
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.kind === 'not_found') notFound();
    return { kind: 'error', id, requestId: err.requestId };
  }
}
