// The calm 404 for every unknown address, unknown incident and page a role may not see.
// It never says which of those it was.
import Link from 'next/link';
import { Logo } from '../components/Logo';
import styles from '../components/story/Story.module.css';

export default function NotFound() {
  return (
    <main id="main" className={styles.page}>
      <div className={styles.notFoundLogo}>
        <Logo href="/app/incidents" />
      </div>
      <div className={styles.calm} data-testid="not-found">
        <p className="marker-muted">404 · not found</p>
        <h1 className={styles.calmTitle}>Nothing here.</h1>
        <p className={styles.calmText}>
          There is no page or incident at this address. <Link href="/app/incidents">Back to incidents →</Link>
        </p>
      </div>
    </main>
  );
}
