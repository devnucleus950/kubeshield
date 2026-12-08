// Block 05: every audit row of one request, in order, including each Kubernetes call.
import { auditDetail, stamp } from '../lib/response-format';
import type { AuditRow } from '../lib/responses';
import styles from './Responses.module.css';

export function RequestTrail({ rows }: { rows: AuditRow[] }) {
  return (
    <section className={styles.block} aria-labelledby="trail-heading">
      <h2 id="trail-heading" className="marker-muted">
        05 / Trail
      </h2>
      <ol className={styles.trail} data-testid="trail">
        {rows.map((r) => (
          <li key={r.id} data-event={r.event}>
            <time dateTime={r.at} className={styles.mono}>
              {stamp(r.at)}
            </time>
            <span>{r.actor_email ?? r.actor_kind}</span>
            <span className={styles.mono}>{r.event}</span>
            <span className={styles.trailDetail}>{auditDetail(r.event, r.detail)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
