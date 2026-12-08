import Link from 'next/link';
import { expiresIn, stamp } from '../lib/response-format';
import { KIND_LABEL } from '../lib/response-types';
import type { RequestSummary } from '../lib/responses';
import { StatusBadge } from './StatusBadge';
import styles from './Responses.module.css';

export function ResponseTable({ items, caption, now, expires = false }: { items: RequestSummary[]; caption: string; now: number; expires?: boolean }) {
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">time utc</th>
            <th scope="col">action</th>
            <th scope="col">target</th>
            <th scope="col">requested by</th>
            <th scope="col">status</th>
            {expires ? <th scope="col">expires in</th> : null}
          </tr>
        </thead>
        <tbody>
          {items.map((r) => (
            <tr key={r.id} data-testid="response-row" data-id={r.id}>
              <td className={styles.mono}>
                <time dateTime={r.requested_at}>{stamp(r.requested_at)}</time>
              </td>
              <td>
                <Link href={`/app/responses/${r.id}`} prefetch={false}>
                  {KIND_LABEL[r.kind]}
                </Link>
              </td>
              <td className={styles.mono}>
                {r.target_namespace}/{r.target_pod}
              </td>
              <td>{r.requested_by_email}</td>
              <td>
                <StatusBadge status={r.status} />
              </td>
              {expires ? <td className={styles.mono}>{r.expires_at ? expiresIn(r.expires_at, now) : ''}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
