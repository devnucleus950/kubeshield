// The incidents list's filters, as they appear in the page URL and in /api/incidents:
//   all (no parameter), ?status=open, ?status=closed, ?min_score=50
// Page URLs are forgiving (an unknown value means "all"); the API route is strict (400).
import { UUID_RE, type IncidentList, type Stats } from './schemas';

export type Filter = { key: 'all' | 'open' | 'closed' | 'score50'; status?: 'open' | 'closed'; min_score?: number };

export const FILTERS: { key: Filter['key']; label: string; query: string }[] = [
  { key: 'all', label: 'all', query: '' },
  { key: 'open', label: 'open', query: 'status=open' },
  { key: 'closed', label: 'closed', query: 'status=closed' },
  { key: 'score50', label: 'score ≥ 50', query: 'min_score=50' },
];

const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);

export function filterFromParams(sp: Record<string, string | string[] | undefined>): Filter {
  const status = one(sp.status);
  if (status === 'open' || status === 'closed') return { key: status, status };
  if (one(sp.min_score) === '50') return { key: 'score50', min_score: 50 };
  return { key: 'all' };
}

export function selectedFromParams(sp: Record<string, string | string[] | undefined>): string | null {
  const s = one(sp.selected);
  return s && UUID_RE.test(s) ? s.toLowerCase() : null;
}

/** The page URL for a filter, optionally with a selected incident. */
export function listHref(f: Filter['key'], selected?: string): string {
  const q = FILTERS.find((x) => x.key === f)!.query;
  const parts = [q, selected ? `selected=${selected}` : ''].filter(Boolean);
  return `/app/incidents${parts.length ? `?${parts.join('&')}` : ''}`;
}

/** What the poller compares: changes here mean "re-render the page". Ignores as_of. */
export function listSignature(items: IncidentList['items'], stats: Stats): string {
  const rows = items.map((i) => `${i.id}:${i.status}:${i.risk_score}:${i.detection_count}:${i.last_event_time}`).join('|');
  return `${stats.open_incidents}/${stats.critical_incidents}/${stats.pods_involved}/${stats.detections_grouped}/${stats.incidents_total}#${rows}`;
}

export const LIST_LIMIT = 50;
