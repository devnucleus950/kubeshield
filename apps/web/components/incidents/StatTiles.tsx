// The four tiles from /v1/stats: open now, critical on file, pods involved, detections grouped.
import type { Stats } from '../../lib/schemas';
import styles from './Incidents.module.css';

export function StatTiles({ stats }: { stats: Stats }) {
  return (
    <dl className={styles.tiles}>
      <div className={styles.tile}>
        <dt>open now</dt>
        <dd className={stats.open_incidents === 0 ? styles.ok : styles.danger} data-testid="tile-open">
          {stats.open_incidents}
        </dd>
      </div>
      <div className={styles.tile}>
        <dt>critical on file</dt>
        <dd className={stats.critical_incidents === 0 ? undefined : styles.danger} data-testid="tile-critical">
          {stats.critical_incidents}
        </dd>
      </div>
      <div className={styles.tile}>
        <dt>pods involved</dt>
        <dd data-testid="tile-pods">{stats.pods_involved}</dd>
      </div>
      <div className={styles.tile}>
        <dt>detections grouped</dt>
        <dd data-testid="tile-grouped">
          {stats.detections_grouped}
          <span className={styles.into}>
            <span aria-hidden="true"> → </span>
            <span className="sr-only"> into </span>
            {stats.incidents_total}
          </span>
        </dd>
      </div>
    </dl>
  );
}
