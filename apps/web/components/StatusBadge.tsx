// A request's status as a square mono tag: info while it moves, ok when done, the signal
// colour only for invalid and failed, muted for the other endings.
import { badgeTone } from '../lib/response-format';
import { STATUS_LABEL, type ResponseStatus } from '../lib/response-types';
import styles from './Responses.module.css';

export function StatusBadge({ status }: { status: ResponseStatus }) {
  return (
    <span className={styles.badge} data-tone={badgeTone(status)} data-testid="status-badge">
      {STATUS_LABEL[status]}
    </span>
  );
}
