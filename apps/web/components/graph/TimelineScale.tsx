// "Timeline to scale": a ruler, one tick per second, square markers placed by event time,
// labels below. SVG with percentage positions (no inline styles: the CSP allows none);
// a nested <svg> at x% lets each marker be centred on its time with fixed pixel offsets.
import type { ScaleModel } from '../../lib/graph/scale';
import styles from './Graph.module.css';

const LINE_Y = 34;

export function TimelineScale({ model, duration }: { model: ScaleModel; duration: string }) {
  const height = model.marks.some((m) => m.row === 1) ? 96 : 78;
  return (
    <section className={styles.scale} aria-labelledby="scale-heading">
      <h2 id="scale-heading" className="marker-muted">
        Timeline to scale · {duration}
      </h2>
      <svg className={styles.scaleSvg} width="100%" height={height} role="img" aria-label={`Timeline to scale, ${duration}: ${model.marks.map((m) => `${m.time} ${m.label}`).join('; ')}`} data-testid="scale">
        <line x1="0" x2="100%" y1={LINE_Y} y2={LINE_Y} className={styles.scaleLine} />
        {model.ticks.map((t, i) => (
          <g key={`t${i}`}>
            <line x1={`${t.pct}%`} x2={`${t.pct}%`} y1={t.major ? LINE_Y - 12 : LINE_Y - 6} y2={LINE_Y} className={t.major ? styles.tickMajor : styles.tick} />
            {t.label ? (
              <text x={`${t.pct}%`} y="12" className={styles.tickLabel} textAnchor={t.pct < 3 ? 'start' : t.pct > 97 ? 'end' : 'middle'}>
                {t.label}
              </text>
            ) : null}
          </g>
        ))}
        {model.marks.map((m, i) => (
          <g key={`m${i}`} data-danger={m.danger ? 'true' : 'false'}>
            <svg x={`${m.pct}%`} y={LINE_Y - 6} width="1" height="1" overflow="visible">
              <rect x={m.anchor === 'start' ? 0 : m.anchor === 'end' ? -12 : -6} y="0" width="12" height="12" className={m.danger ? styles.markDanger : styles.mark} />
            </svg>
            <text x={`${m.pct}%`} y={LINE_Y + 30 + m.row * 18} textAnchor={m.anchor} className={m.danger ? styles.markLabelDanger : styles.markLabel}>
              {m.label}
            </text>
          </g>
        ))}
      </svg>
    </section>
  );
}
