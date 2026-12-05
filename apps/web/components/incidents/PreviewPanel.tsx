// The preview of the selected incident: headline, big score with its breakdown in mono,
// a five-line timeline (grouped by second) and the link to the full story.
// All words come from the API (headline, rule names); nothing is invented here.
import Link from 'next/link';
import { capitalise, entryName, factorShort, groupBySecond, shortId } from '../../lib/format';
import type { Incident } from '../../lib/schemas';
import styles from './Incidents.module.css';

export function PreviewPanel({ incident }: { incident: Incident }) {
  const groups = groupBySecond(incident.explanation.timeline).slice(0, 5);
  const factors = incident.risk_factors.map(factorShort);
  return (
    <aside className={styles.preview} aria-labelledby="preview-title" data-testid="preview">
      <div className={styles.previewHead}>
        <p className="marker">preview · {shortId(incident.id)}</p>
        <h2 id="preview-title" className={styles.previewTitle}>
          {capitalise(incident.explanation.headline)}
        </h2>
      </div>
      <div className={styles.previewScore}>
        <span className={incident.risk_band === 'critical' ? styles.bigDanger : styles.big} aria-label={`risk ${incident.risk_score}`}>
          {incident.risk_score}
        </span>
        <p className={styles.breakdown} aria-label={`Score breakdown: ${factors.join(', ')}`}>
          <span>{factors[0]}</span>
          {factors.length > 1 ? <span>{factors.slice(1).filter((f) => !f.endsWith('capped')).join(' ')}</span> : null}
          {factors.some((f) => f.endsWith('capped')) ? <span>{factors.find((f) => f.endsWith('capped'))}</span> : null}
        </p>
      </div>
      <ol className={styles.mini}>
        {groups.map((g) => (
          <li key={`${g.date}${g.time}`} className={g.danger ? styles.miniDanger : undefined}>
            <span className={styles.miniTime}>:{g.time.slice(6)}</span>
            <span className={styles.miniText}>{g.entries.map(entryName).join(' · ')}</span>
          </li>
        ))}
      </ol>
      <Link href={`/app/incidents/${incident.id}`} className={styles.open}>
        <span>Open the full story</span>
        <span aria-hidden="true">→</span>
      </Link>
    </aside>
  );
}
