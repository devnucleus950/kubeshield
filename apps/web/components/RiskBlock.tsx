// The square risk block. Signal fill (tangerine) only when the band is critical;
// otherwise outlined. The number is always readable as text by screen readers too.
import styles from './RiskBlock.module.css';

export function RiskBlock({ score, band, size = 'row' }: { score: number; band: string; size?: 'row' | 'compact' }) {
  const critical = band === 'critical';
  return (
    <span className={`${styles.block} ${styles[size]} ${critical ? styles.critical : styles.plain}`} aria-label={`risk ${score}, ${band}`} role="img">
      {size === 'compact' ? <span className={styles.word}>RISK</span> : null}
      <span className={styles.score}>{score}</span>
    </span>
  );
}
