// "01 / How N adds up": the score ruler. Drawn as SVG with percentage geometry, so the
// page needs no inline style attributes (the CSP allows none). Colours come from the
// CSS module (tokens only). The words under the bar are the API's own factor labels.
import { rulerHeading, rulerLabel, rulerModel } from '../../lib/ruler';
import type { RiskFactor } from '../../lib/schemas';
import styles from './Story.module.css';

const H = 56;

export function ScoreRuler({ score, factors }: { score: number; factors: readonly RiskFactor[] }) {
  const m = rulerModel(factors);
  return (
    <section className={styles.ruler} aria-labelledby="ruler-heading">
      <h2 id="ruler-heading" className="marker-muted">
        01 / {rulerHeading(score, m)}
      </h2>
      <svg className={styles.bar} width="100%" height={H} role="img" aria-label={rulerLabel(score, m)} data-testid="ruler">
        <defs>
          <pattern id="ks-ruler-hatch" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="9" className={styles.hatchLine} strokeWidth="4" />
          </pattern>
        </defs>
        <rect x="0" y="0.5" width="100%" height={H - 1} className={styles.barTrack} />
        {m.segments.map((s) => (
          <rect key={s.key} x={`${s.start}%`} y="0.5" width={`${s.width}%`} height={H - 1} className={s.filled ? styles.segFilled : styles.segOutline} data-key={s.key} />
        ))}
        {m.capAt !== null ? <rect x={`${m.capAt}%`} y="0.5" width={`${100 - m.capAt}%`} height={H - 1} fill="url(#ks-ruler-hatch)" data-testid="ruler-hatch" /> : null}
        {m.segments.map((s) => (
          <g key={`t-${s.key}`} className={s.filled ? styles.segTextOn : styles.segText}>
            {s.word ? (
              <text x={`${s.start + 0.8}%`} y="19" className={styles.segWord}>
                {s.word}
              </text>
            ) : null}
            <text x={`${s.start + 0.8}%`} y={s.word ? 43 : 36} className={s.word ? styles.segNum : styles.segNumSmall}>
              {s.key === 'base' ? s.points : `+${s.points}`}
            </text>
          </g>
        ))}
        {m.capAt !== null ? <line x1={`${m.capAt}%`} x2={`${m.capAt}%`} y1="0" y2={H} className={styles.capLine} data-testid="ruler-cap" /> : null}
      </svg>
      <ul className={styles.factorLines}>
        {m.lines.map((l) => (
          <li key={l.key}>
            <span className={l.key === 'clamp' ? styles.factorPointsDanger : styles.factorPoints}>{l.signed}</span> {l.label}
            {l.key === 'clamp' ? <span className={styles.factorNote}> (the hatched part)</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
