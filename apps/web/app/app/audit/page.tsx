// /app/audit: every row of the append-only trail, newest first, 50 a page, filtered by
// event and request in the URL. Everyone signed in may read it; nobody can change it.
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppHeader } from '../../../components/AppHeader';
import { requirePageSession } from '../../../lib/auth/guard';
import { requireRole } from '../../../lib/auth/roles';
import { responseSettings } from '../../../lib/config';
import { shortId } from '../../../lib/format';
import { auditDetail, stamp } from '../../../lib/response-format';
import { AUDIT_EVENTS, type AuditEvent } from '../../../lib/response-types';
import { auditPage, awaitingCount } from '../../../lib/responses';
import { UUID_RE } from '../../../lib/schemas';
import styles from '../../../components/Responses.module.css';

export const metadata: Metadata = { title: 'Audit' };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function AuditPage({ searchParams }: { searchParams: Search }) {
  const session = await requirePageSession();
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const event = (AUDIT_EVENTS as readonly string[]).includes(one(sp.event) ?? '') ? (one(sp.event) as AuditEvent) : undefined;
  const request = UUID_RE.test(one(sp.request) ?? '') ? one(sp.request)!.toLowerCase() : undefined;
  const before = /^\d{1,18}$/.test(one(sp.before) ?? '') ? one(sp.before) : undefined;
  const page = await auditPage({ event, request, before });
  const admin = requireRole(session, 'admin');
  const awaiting = admin ? await awaitingCount(responseSettings().RESPONSE_REQUEST_TTL_MINUTES) : undefined;
  const href = (o: { event?: string; request?: string; before?: string }) => {
    const q = new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => Boolean(e[1]))).toString();
    return `/app/audit${q ? `?${q}` : ''}`;
  };

  return (
    <>
      <AppHeader variant="nav" active="audit" showUsers={admin} awaiting={awaiting} />
      <main id="main" className={styles.page}>
        <p className="marker">01 / Audit</p>
        <h1 className={styles.headline}>Who did what, and when.</h1>
        <nav className={styles.filters} aria-label="Filter by event">
          <Link href={href({ request })} aria-current={!event ? 'page' : undefined}>
            all events
          </Link>
          {AUDIT_EVENTS.map((e) => (
            <Link key={e} href={href({ event: e, request })} aria-current={event === e ? 'page' : undefined}>
              {e}
            </Link>
          ))}
        </nav>
        {request ? (
          <p className={styles.pager}>
            Request {shortId(request)} only · <Link href={href({ event })}>show every request</Link>
          </p>
        ) : null}
        {page.items.length ? (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="sr-only">Audit rows, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">time utc</th>
                  <th scope="col">request</th>
                  <th scope="col">actor</th>
                  <th scope="col">event</th>
                  <th scope="col">from → to</th>
                  <th scope="col">detail</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((a) => (
                  <tr key={a.id} data-testid="audit-row" data-event={a.event}>
                    <td className={styles.mono}>
                      <time dateTime={a.at}>{stamp(a.at)}</time>
                    </td>
                    <td className={styles.mono}>
                      <Link href={`/app/responses/${a.request_id}`} prefetch={false}>
                        {shortId(a.request_id)}
                      </Link>{' '}
                      <Link href={href({ event, request: a.request_id })} prefetch={false} aria-label={`show only request ${shortId(a.request_id)}`}>
                        only
                      </Link>
                    </td>
                    <td>{a.actor_email ?? a.actor_kind}</td>
                    <td className={styles.mono}>{a.event}</td>
                    <td className={styles.mono}>{a.to_status ? `${a.from_status ?? 'new'} → ${a.to_status}` : ''}</td>
                    <td className={styles.muted}>{auditDetail(a.event, a.detail)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.muted}>Nothing recorded{event || request ? ' for this filter' : ' yet'}.</p>
        )}
        {page.next_before ? (
          <p className={styles.pager}>
            <Link href={href({ event, request, before: page.next_before })} prefetch={false}>
              older →
            </Link>
          </p>
        ) : null}
      </main>
    </>
  );
}
