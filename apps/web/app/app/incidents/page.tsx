// /app/incidents: what KubeShield has on file. Rendered on the server from the read API
// (never cached: every request is dynamic and the client fetches with no-store).
// Filters and the selected row live in the URL; a small client component polls
// /api/incidents and re-renders the page when something changed.
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppHeader } from '../../../components/AppHeader';
import { IncidentsPoller } from '../../../components/incidents/IncidentsPoller';
import { IncidentTable } from '../../../components/incidents/IncidentTable';
import { LiveStatus } from '../../../components/incidents/LiveStatus';
import { PreviewPanel } from '../../../components/incidents/PreviewPanel';
import { StatTiles } from '../../../components/incidents/StatTiles';
import { LoadError } from '../../../components/LoadError';
import { api, ApiError } from '../../../lib/api-client';
import { requirePageSession } from '../../../lib/auth/guard';
import { requireRole } from '../../../lib/auth/roles';
import { authSettings } from '../../../lib/config';
import { awaitingFor } from '../../../lib/nav';
import { listHeadline } from '../../../lib/format';
import { FILTERS, filterFromParams, LIST_LIMIT, listHref, listSignature, selectedFromParams } from '../../../lib/list-query';
import type { Incident, IncidentList, Stats } from '../../../lib/schemas';
import styles from '../../../components/incidents/Incidents.module.css';

export const metadata: Metadata = { title: 'Incidents' };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function IncidentsPage({ searchParams }: { searchParams: Search }) {
  const session = await requirePageSession();
  const sp = await searchParams;
  const filter = filterFromParams(sp);
  const wanted = selectedFromParams(sp);
  const pollQuery = FILTERS.find((f) => f.key === filter.key)!.query;
  const intervalMs = authSettings().INCIDENTS_POLL_SECONDS * 1000;

  let stats: Stats | null = null;
  let list: IncidentList | null = null;
  let failure: ApiError | null = null;
  try {
    [stats, list] = await Promise.all([api().stats(), api().listIncidents({ status: filter.status, min_score: filter.min_score, limit: LIST_LIMIT })]);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    failure = err;
  }

  const selected = list ? (list.items.find((i) => i.id === wanted) ?? list.items[0] ?? null) : null;
  let preview: Incident | null = null;
  if (selected) {
    try {
      const d = await api().incident(selected.id);
      if (!('merged_into' in d)) preview = d;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }

  return (
    <>
      <AppHeader variant="nav" active="incidents" showUsers={requireRole(session, 'admin')} awaiting={await awaitingFor(session)} right={<LiveStatus role={session.role} initialOk={!failure} />} />
      <main id="main" className={styles.page}>
        <IncidentsPoller query={pollQuery} signature={stats && list ? listSignature(list.items, stats) : 'error'} intervalMs={intervalMs} />
        <div className={styles.top}>
          <div>
            <p className="marker">01 / Incidents</p>
            <h1 className={styles.headline}>{stats ? listHeadline(stats.open_incidents, stats.incidents_total) : 'Incidents'}</h1>
          </div>
          <nav className={styles.filters} aria-label="Filter incidents">
            {FILTERS.map((f) => (
              <Link key={f.key} href={listHref(f.key)} className={styles.filter} aria-current={filter.key === f.key ? 'page' : undefined}>
                {f.label}
              </Link>
            ))}
          </nav>
        </div>

        {failure || !stats || !list ? (
          <LoadError retrying requestId={failure?.requestId} />
        ) : (
          <>
            <StatTiles stats={stats} />
            {stats.incidents_total === 0 ? (
              <div className={styles.empty} data-testid="empty">
                <span className="live-dot" aria-hidden="true" />
                <p>Nothing to report. KubeShield is watching.</p>
              </div>
            ) : list.items.length === 0 ? (
              <div className={styles.empty} data-testid="empty-filter">
                <p>No incidents match this filter.</p>
              </div>
            ) : (
              <div className={styles.split}>
                <IncidentTable items={list.items} filter={filter.key} selectedId={selected?.id ?? null} more={list.next_before !== null} />
                {preview ? <PreviewPanel incident={preview} /> : <LoadError />}
              </div>
            )}
          </>
        )}
      </main>
    </>
  );
}
