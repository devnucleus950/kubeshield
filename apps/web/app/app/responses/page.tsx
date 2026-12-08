// /app/responses: what waits for approval first, then the recent requests (newest first,
// 50 a page, status filter in the URL). Everyone signed in may look.
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppHeader } from '../../../components/AppHeader';
import { Poller } from '../../../components/Poller';
import { ResponderBanner } from '../../../components/ResponderBanner';
import { ResponseTable } from '../../../components/ResponseTable';
import { requirePageSession } from '../../../lib/auth/guard';
import { requireRole } from '../../../lib/auth/roles';
import { authSettings, responseSettings } from '../../../lib/config';
import { RESPONSE_STATUSES, STATUS_LABEL, type ResponseStatus } from '../../../lib/response-types';
import { listView, parseCursor } from '../../../lib/responses';
import styles from '../../../components/Responses.module.css';

export const metadata: Metadata = { title: 'Responses' };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function ResponsesPage({ searchParams }: { searchParams: Search }) {
  const session = await requirePageSession();
  const sp = await searchParams;
  // Page URLs are forgiving: an unknown value means "everything".
  const status = typeof sp.status === 'string' && (RESPONSE_STATUSES as readonly string[]).includes(sp.status) ? (sp.status as ResponseStatus) : undefined;
  const before = typeof sp.before === 'string' && parseCursor(sp.before) ? sp.before : undefined;
  const view = await listView({ status, before }, responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
  const query = new URLSearchParams({ ...(status ? { status } : {}), ...(before ? { before } : {}) }).toString();
  const now = Date.now();
  const admin = requireRole(session, 'admin');

  return (
    <>
      <AppHeader variant="nav" active="responses" showUsers={admin} awaiting={admin ? view.awaiting : undefined} />
      <main id="main" className={styles.page}>
        <Poller url={`/api/responses${query ? `?${query}` : ''}`} signature={view.signature} intervalMs={authSettings().INCIDENTS_POLL_SECONDS * 1000} />
        <ResponderBanner state={view.responder.state} lastSeen={view.responder.last_seen_at} />

        <section aria-labelledby="waiting-heading" className={styles.block}>
          <h1 id="waiting-heading" className="marker">
            01 / Waiting for approval
          </h1>
          {view.waiting.length ? (
            <ResponseTable items={view.waiting} caption="Requests waiting for an admin" now={now} expires />
          ) : (
            <p className={styles.muted} data-testid="nothing-waiting">
              Nothing is waiting.
            </p>
          )}
        </section>

        <section aria-labelledby="recent-heading" className={styles.block}>
          <h2 id="recent-heading" className="marker-muted">
            02 / Recent
          </h2>
          <nav className={styles.filters} aria-label="Filter by status">
            <Link href="/app/responses" aria-current={!status ? 'page' : undefined}>
              all
            </Link>
            {RESPONSE_STATUSES.map((s) => (
              <Link key={s} href={`/app/responses?status=${s}`} aria-current={status === s ? 'page' : undefined}>
                {STATUS_LABEL[s]}
              </Link>
            ))}
          </nav>
          {view.items.length ? (
            <ResponseTable items={view.items} caption="Recent requests, newest first" now={now} />
          ) : (
            <p className={styles.muted}>{status ? 'No requests with this status.' : 'No responses have been requested yet.'}</p>
          )}
          {view.next_before ? (
            <p className={styles.pager}>
              <Link href={`/app/responses?${new URLSearchParams({ ...(status ? { status } : {}), before: view.next_before })}`} prefetch={false}>
                older →
              </Link>
            </p>
          ) : null}
        </section>
      </main>
    </>
  );
}
