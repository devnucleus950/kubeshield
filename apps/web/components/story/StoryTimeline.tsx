// "02 / Timeline": the explanation's timeline grouped by second. Square markers, signal
// for credential access and later stages. The bold words are the rule names, the plain
// sentence is the API's fact, the mono line is the command line from the process tree.
import type { StoryGroup } from '../../lib/story';
import styles from './Story.module.css';

export function StoryTimeline({ groups }: { groups: readonly StoryGroup[] }) {
  return (
    <section aria-labelledby="timeline-heading">
      <h2 id="timeline-heading" className="marker-muted">
        02 / Timeline · UTC
      </h2>
      {groups.length === 0 ? (
        <p className={styles.muted}>No timeline entries.</p>
      ) : (
        <ol className={styles.timeline}>
          {groups.map((g, i) => (
            <li key={`${g.date}-${g.time}-${i}`} className={g.danger ? styles.tlDanger : styles.tlItem} data-danger={g.danger ? 'true' : 'false'}>
              <span className={styles.tlMarker} aria-hidden="true" />
              <p className={styles.tlMeta}>
                <time dateTime={`${g.date}T${g.time}Z`}>{g.time}</time> · {g.stages.join(', ')} · {g.rules.join(', ')}
              </p>
              <p className={styles.tlName}>{g.names.join(' · ')}</p>
              {g.facts.map((f) => (
                <p key={f} className={styles.tlFact}>
                  {f}
                </p>
              ))}
              {g.commands.map((c) => (
                <p key={c} className={styles.tlCmd}>
                  <code>{c}</code>
                </p>
              ))}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
