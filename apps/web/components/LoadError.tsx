// The calm message for anything that went wrong reading the API (section 10): never raw
// data, never a sign-in problem. The request id helps match the server log line.
import styles from './LoadError.module.css';

export function LoadError({ retrying = false, requestId }: { retrying?: boolean; requestId?: string }) {
  return (
    <div className={styles.box} role="status" data-testid="load-error">
      <p className={styles.title}>Could not load this right now.</p>
      <p className={styles.text}>{retrying ? 'KubeShield keeps trying and will show the data as soon as it is back.' : 'Try again in a moment.'}</p>
      {requestId ? <p className={styles.id}>request {requestId}</p> : null}
    </div>
  );
}
