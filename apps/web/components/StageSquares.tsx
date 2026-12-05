// Four 14px squares: execution, discovery, credential access, command and control.
import { stageSquares } from '../lib/stages';
import styles from './StageSquares.module.css';

export function StageSquares({ stages }: { stages: readonly string[] }) {
  const m = stageSquares(stages);
  return (
    <span className={styles.wrap} role="img" aria-label={m.label}>
      {m.squares.map((s) => (
        <span key={s.stage} className={`${styles.square} ${s.present ? (s.tone === 'signal' ? styles.signal : styles.text) : styles.absent}`} data-stage={s.stage} data-present={s.present} />
      ))}
      {m.others.length ? (
        <span className={styles.others} aria-hidden="true">
          {m.others.join(', ')}
        </span>
      ) : null}
    </span>
  );
}
