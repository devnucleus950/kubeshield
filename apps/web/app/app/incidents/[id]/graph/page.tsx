// /app/incidents/<id>/graph: the process tree as a graph (section 9). The layout is computed
// here, on the server, once per request; the client component only draws it. More than
// GRAPH_NODE_LIMIT processes, a tree the API cut short, or ?view=text: the text tree.
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppHeader } from '../../../../../components/AppHeader';
import { GraphView } from '../../../../../components/graph/GraphView';
import { TimelineScale } from '../../../../../components/graph/TimelineScale';
import { LoadError } from '../../../../../components/LoadError';
import { RiskBlock } from '../../../../../components/RiskBlock';
import { TextTree } from '../../../../../components/story/TextTree';
import { requirePageSession } from '../../../../../lib/auth/guard';
import { shortId } from '../../../../../lib/format';
import { GRAPH_NODE_LIMIT, graphHeadline, graphModel } from '../../../../../lib/graph/layout';
import { scaleModel } from '../../../../../lib/graph/scale';
import { loadIncident } from '../../../../../lib/incident-page';
import { UUID_RE } from '../../../../../lib/schemas';
import { duration, storyTimeline, walkTree } from '../../../../../lib/story';
import styles from '../../../../../components/graph/Graph.module.css';

type Params = Promise<{ id: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  return { title: UUID_RE.test(id) ? `Graph ${shortId(id.toLowerCase())}` : 'Graph' };
}

export default async function ProcessGraphPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  await requirePageSession();
  const loaded = await loadIncident((await params).id);
  const wantText = (await searchParams).view === 'text';
  const id = loaded.kind === 'ok' ? loaded.incident.id : loaded.id;
  const crumbs = [{ label: 'incidents', href: '/app/incidents' }, { label: shortId(id), href: `/app/incidents/${id}` }, { label: 'graph' }];

  if (loaded.kind !== 'ok') {
    return (
      <>
        <AppHeader variant="crumbs" crumbs={crumbs} />
        <main id="main" className={styles.page}>
          {loaded.kind === 'merged' ? (
            <div className={styles.notice} data-testid="merged">
              This incident is now part of another one. <Link href={`/app/incidents/${loaded.into}/graph`}>Open the graph of {shortId(loaded.into)} →</Link>
            </div>
          ) : (
            <LoadError requestId={loaded.requestId} />
          )}
        </main>
      </>
    );
  }

  const i = loaded.incident;
  const tree = i.process_tree;
  const count = walkTree(tree.roots).length;
  const tooLarge = count > GRAPH_NODE_LIMIT;
  const asText = wantText || tooLarge || tree.truncated;
  const model = asText ? null : graphModel(i);
  const headline = graphHeadline(tree.roots, i.detections);
  const containers = [...new Set(tree.roots.map((r) => r.container_id).filter((c): c is string => !!c))];
  const containerText = containers.length === 1 ? `container ${containers[0]}` : `${containers.length} containers`;
  const groups = storyTimeline(i.explanation.timeline, i.detections, tree.roots);

  return (
    <>
      <AppHeader variant="crumbs" crumbs={crumbs} right={<RiskBlock score={i.risk_score} band={i.risk_band} size="compact" />} />
      <main id="main" className={styles.page}>
        <p className={i.risk_band === 'critical' ? 'marker' : 'marker-muted'}>03 / Who started what</p>
        <h1 className={styles.headline}>{asText ? (tooLarge || tree.truncated ? 'Too many processes to draw.' : headline) : headline}</h1>
        <p className={styles.links}>
          {asText && !tooLarge && !tree.truncated ? <Link href={`/app/incidents/${i.id}/graph`}>show as graph</Link> : null}
          {!asText ? <Link href={`/app/incidents/${i.id}/graph?view=text`}>show as text</Link> : null}
          <Link href={`/app/incidents/${i.id}`}>back to the story</Link>
        </p>

        {asText ? (
          <>
            {tooLarge || tree.truncated ? (
              <p className={styles.notice} role="note" data-testid="graph-notice">
                {tree.truncated ? 'The process tree was cut short when it was stored' : `This incident has ${count} processes`}, so the graph is not drawn. The text tree below shows
                {tree.truncated ? ' what was kept.' : ' all of them.'}
              </p>
            ) : null}
            <section className={styles.textPanel} aria-label="Process tree as text">
              <div className={styles.textHead}>
                <span>{containerText} · processes behind detections only</span>
              </div>
              <TextTree roots={tree.roots} detections={i.detections} truncated={tree.truncated} />
            </section>
          </>
        ) : (
          <GraphView nodes={model!.nodes} edges={model!.edges} topId={model!.topId} container={containerText} />
        )}

        <TimelineScale model={scaleModel(i.first_event_time, i.last_event_time, groups)} duration={duration(i.first_event_time, i.last_event_time, true)} />
      </main>
    </>
  );
}
