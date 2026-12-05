// The incidents table. Each row is one link (stretched over the row) that selects the
// incident: ?selected=<id> keeps the filter, so the view can be shared or reloaded.
import Link from 'next/link';
import { lastSeen, shortId } from '../../lib/format';
import { listHref, type Filter } from '../../lib/list-query';
import type { ListItem } from '../../lib/schemas';
import { RiskBlock } from '../RiskBlock';
import { StageSquares } from '../StageSquares';
import styles from './Incidents.module.css';

export function IncidentTable({ items, filter, selectedId, more }: { items: ListItem[]; filter: Filter['key']; selectedId: string | null; more: boolean }) {
  return (
    <div className={styles.tablePanel}>
      <table className={styles.table}>
        <caption className="sr-only">Incidents, newest first. Choose one to preview it.</caption>
        <thead>
          <tr>
            <th scope="col">risk</th>
            <th scope="col">pod</th>
            <th scope="col">
              stages <span aria-hidden="true">· E D C X</span>
            </th>
            <th scope="col">
              <abbr title="detections">det</abbr>
            </th>
            <th scope="col">last seen utc</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => {
            const selected = i.id === selectedId;
            return (
              <tr key={i.id} className={selected ? styles.selectedRow : undefined} data-testid="incident-row" data-id={i.id}>
                <td>
                  <RiskBlock score={i.risk_score} band={i.risk_band} />
                </td>
                <td>
                  <Link href={listHref(filter, i.id)} className={styles.rowLink} aria-current={selected ? 'true' : undefined} scroll={false}>
                    <span className={styles.pod}>{i.pod ?? 'unknown pod'}</span>
                  </Link>
                  <span className={styles.podMeta}>
                    {i.namespace ?? 'unknown namespace'} · {shortId(i.id)}
                    {i.previous_incident_id ? ` · follows ${shortId(i.previous_incident_id)}` : ''}
                    {i.status === 'open' ? <span className={styles.openTag}>open</span> : null}
                  </span>
                </td>
                <td>
                  <StageSquares stages={i.stages} />
                </td>
                <td className={styles.num}>{i.detection_count}</td>
                <td className={styles.num}>
                  <time dateTime={i.last_event_time}>{lastSeen(i.last_event_time)}</time>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className={styles.legend}>
        E execution · D discovery · C credential access · X command and control
        {more ? <span className={styles.more}> · showing the 50 most recent</span> : null}
      </p>
    </div>
  );
}
