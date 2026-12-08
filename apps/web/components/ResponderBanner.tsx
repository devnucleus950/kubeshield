import { bannerText } from '../lib/response-format';
import styles from './Responses.module.css';

export function ResponderBanner({ state, lastSeen }: { state: 'on' | 'off' | 'offline'; lastSeen: string | null }) {
  return (
    <p className={styles.banner} data-state={state} data-testid="responder-banner">
      <span className="live-dot" data-state={state === 'offline' ? 'error' : undefined} aria-hidden="true" />
      {bannerText(state, lastSeen)}
    </p>
  );
}
