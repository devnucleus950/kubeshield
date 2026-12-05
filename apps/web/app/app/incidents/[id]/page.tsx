// /app/incidents/<id>: one incident as a story (section 9). Rendered on the server from
// GET /v1/incidents/<id>; every number and sentence comes from that response. An id that
// is not a UUID, or that the API does not know, is a calm 404; a merged incident shows a
// link to the incident it was merged into.
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppHeader } from '../../../../components/AppHeader';
import { LoadError } from '../../../../components/LoadError';
import { ScoreRuler } from '../../../../components/story/ScoreRuler';
import { StoryTimeline } from '../../../../components/story/StoryTimeline';
import { TextTree } from '../../../../components/story/TextTree';
import { api, ApiError } from '../../../../lib/api-client';
import { requirePageSession } from '../../../../lib/auth/guard';
import { capitalise, shortId } from '../../../../lib/format';
import { UUID_RE, type Incident } from '../../../../lib/schemas';
import { riskFacts, storyTimeline, timeWindow } from '../../../../lib/story';
import styles from '../../../../components/story/Story.module.css';

type Params = Promise<{ id: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  return { title: UUID_RE.test(id) ? `Incident ${shortId(id.toLowerCase())}` : 'Incident' };
}

export default async function IncidentStoryPage({ params }: { params: Params }) {
  await requirePageSession();
  const { id: raw } = await params;
  if (!UUID_RE.test(raw)) notFound();
  const id = raw.toLowerCase();

  let incident: Incident | null = null;
  let mergedInto: string | null = null;
  let failure: ApiError | null = null;
  try {
    const d = await api().incident(id);
    if ('merged_into' in d) mergedInto = d.merged_into;
    else incident = d;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    if (err.kind === 'not_found') notFound();
    failure = err;
  }

  const crumbs = [{ label: 'incidents', href: '/app/incidents' }, { label: shortId(id) }];

  if (mergedInto) {
    return (
      <>
        <AppHeader variant="crumbs" crumbs={crumbs} />
        <main id="main" className={styles.page}>
          <div className={styles.calm} data-testid="merged">
            <p className="marker-muted">Incident {shortId(id)} · merged</p>
            <h1 className={styles.calmTitle}>This incident is now part of another one.</h1>
            <p className={styles.calmText}>
              Later activity joined it to a longer story. <Link href={`/app/incidents/${mergedInto}`}>Open incident {shortId(mergedInto)} →</Link>
            </p>
          </div>
        </main>
      </>
    );
  }

  if (!incident) {
    return (
      <>
        <AppHeader variant="crumbs" crumbs={crumbs} />
        <main id="main" className={styles.page}>
          <LoadError requestId={failure?.requestId} />
        </main>
      </>
    );
  }

  const i = incident;
  const e = i.explanation;
  const critical = i.risk_band === 'critical';
  const graphHref = `/app/incidents/${i.id}/graph`;
  const groups = storyTimeline(e.timeline, i.detections, i.process_tree.roots);

  return (
    <>
      <AppHeader
        variant="crumbs"
        crumbs={crumbs}
        right={
          <Link href={graphHref} prefetch={false} className={styles.headerLink}>
            graph view
          </Link>
        }
      />
      <main id="main" className={styles.page}>
        <div className={styles.head}>
          <div className={styles.headText}>
            <p className={critical ? 'marker' : 'marker-muted'} data-testid="incident-line">
              Incident {shortId(i.id)} · {i.risk_band} · {i.status}
              {i.reopen_count > 0 ? ` · reopened ${i.reopen_count}×` : ''}
            </p>
            <h1 className={styles.title}>{capitalise(e.headline || i.title)}</h1>
            <p className={styles.meta}>
              {i.pod ? (
                <span>
                  <span className={styles.metaKey}>pod</span> {i.pod}
                </span>
              ) : null}
              {i.workload_name ? (
                <span>
                  <span className={styles.metaKey}>{workloadWord(i.workload_kind)}</span> {i.workload_name}
                </span>
              ) : null}
              <span className={styles.metaKey}>{timeWindow(i.first_event_time, i.last_event_time)}</span>
              {i.previous_incident_id ? (
                <span>
                  <span className={styles.metaKey}>follows</span> <Link href={`/app/incidents/${i.previous_incident_id}`}>{shortId(i.previous_incident_id)}</Link>
                </span>
              ) : null}
            </p>
          </div>
          <div className={critical ? styles.bigRiskCritical : styles.bigRisk} role="img" aria-label={`risk score ${i.risk_score}, ${i.risk_band}`} data-testid="big-risk">
            <span className={styles.bigRiskWord} aria-hidden="true">
              Risk score
            </span>
            <span className={styles.bigRiskNum} aria-hidden="true">
              {i.risk_score}
            </span>
            <span className={styles.bigRiskFacts} aria-hidden="true">
              {riskFacts(i)}
            </span>
          </div>
        </div>

        <ScoreRuler score={i.risk_score} factors={i.risk_factors} />

        <div className={styles.columns}>
          <StoryTimeline groups={groups} />
          <div className={styles.side}>
            <section aria-labelledby="paragraph-heading">
              <h2 id="paragraph-heading" className="marker-muted">
                03 / In one paragraph
              </h2>
              <p className={styles.paragraph}>{e.summary}</p>
            </section>
            <section aria-labelledby="check-heading">
              <h2 id="check-heading" className="marker-muted">
                04 / What to check
              </h2>
              <ol className={styles.checks}>
                {e.what_to_check.map((c, n) => (
                  <li key={c}>
                    <span className={styles.checkNum} aria-hidden="true">
                      {String(n + 1).padStart(2, '0')}
                    </span>
                    <span>{c}</span>
                  </li>
                ))}
              </ol>
            </section>
            {e.limits.length ? (
              <aside className={styles.limits} aria-label="Limits">
                <span className={styles.limitsWord}>Limits</span> {e.limits.join(' ')}
              </aside>
            ) : null}
            <button type="button" className={styles.respond} disabled aria-disabled="true">
              Respond · arrives in Phase 5
            </button>
          </div>
        </div>

        <section className={styles.treePanel} aria-labelledby="tree-heading">
          <div className={styles.treeHead}>
            <h2 id="tree-heading" className="marker-muted">
              05 / Who started what
            </h2>
            <Link href={graphHref} prefetch={false} className={styles.monoLink}>
              open as graph →
            </Link>
          </div>
          <TextTree roots={i.process_tree.roots} detections={i.detections} truncated={i.process_tree.truncated} />
        </section>
      </main>
    </>
  );
}

/** "deploy", "statefulset", ... as in the reference ("deploy payments"). */
function workloadWord(kind: string | null): string {
  if (!kind) return 'workload';
  return kind === 'Deployment' ? 'deploy' : kind.toLowerCase();
}
