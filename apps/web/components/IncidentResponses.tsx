// On the incident page: what has been asked for this incident, and who acknowledged it.
import Link from 'next/link';
import { shortId } from '../lib/format';
import { stamp } from '../lib/response-format';
import { KIND_LABEL } from '../lib/response-types';
import type { incidentResponses } from '../lib/responses';
import { StatusBadge } from './StatusBadge';
import styles from './Responses.module.css';

export function IncidentResponses({ data }: { data: Awaited<ReturnType<typeof incidentResponses>> | null }) {
  return (
    <section aria-labelledby="responses-heading" data-testid="incident-responses">
      <h2 id="responses-heading" className="marker-muted">
        Responses for this incident
      </h2>
      {!data ? (
        <p className={styles.muted}>Could not load the responses right now.</p>
      ) : (
        <>
          {data.acknowledged ? (
            <p data-testid="acknowledged">
              Acknowledged by {data.acknowledged.by}, approved by {data.acknowledged.approved_by} · <span className={styles.mono}>{stamp(data.acknowledged.at)} UTC</span>
            </p>
          ) : null}
          {data.items.length ? (
            <ul className={styles.calls}>
              {data.items.map((r) => (
                <li key={r.id}>
                  <Link href={`/app/responses/${r.id}`} prefetch={false}>
                    {KIND_LABEL[r.kind]} {shortId(r.id)}
                  </Link>
                  <StatusBadge status={r.status} />
                  <span className={styles.mono}>{stamp(r.requested_at)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>None yet.</p>
          )}
        </>
      )}
    </section>
  );
}
