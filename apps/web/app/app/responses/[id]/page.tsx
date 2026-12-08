// /app/responses/<id>: one request in five blocks: request, plan, dry run, decision and
// trail. It refreshes itself while the request is planning, approved or executing. Reasons,
// notes and cluster messages are rendered as text.
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppHeader } from '../../../../components/AppHeader';
import { DecisionActions } from '../../../../components/DecisionActions';
import { PlanView } from '../../../../components/PlanView';
import { Poller } from '../../../../components/Poller';
import { RequestTrail } from '../../../../components/RequestTrail';
import { ResponderBanner } from '../../../../components/ResponderBanner';
import { StatusBadge } from '../../../../components/StatusBadge';
import { requirePageSession } from '../../../../lib/auth/guard';
import { requireRole } from '../../../../lib/auth/roles';
import { responseSettings } from '../../../../lib/config';
import { shortId } from '../../../../lib/format';
import { stamp, visible } from '../../../../lib/response-format';
import { isMoving, KIND_LABEL } from '../../../../lib/response-types';
import { detailView, OWN_REQUEST } from '../../../../lib/responses';
import { UUID_RE } from '../../../../lib/schemas';
import styles from '../../../../components/Responses.module.css';

type Params = Promise<{ id: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  return { title: UUID_RE.test(id) ? `Response ${shortId(id.toLowerCase())}` : 'Response' };
}

export default async function ResponsePage({ params }: { params: Params }) {
  const session = await requirePageSession();
  const { id } = await params;
  const settings = responseSettings();
  const view = await detailView(id, settings.RESPONSE_REQUEST_TTL_MINUTES);
  if (!view) notFound();
  const r = view.request;

  const analyst = requireRole(session, 'analyst');
  const own = r.requested_by === session.userId;
  const waiting = r.status === 'awaiting_approval';
  const expired = r.expires_at !== null && Date.parse(r.expires_at) <= Date.now();
  const mayDecide = waiting && !expired && !own && requireRole(session, 'admin');
  const allowed = {
    approve: mayDecide,
    reject: mayDecide,
    cancel: analyst && own && (waiting || r.status === 'planning'),
    undo: analyst && r.kind === 'isolate' && r.status === 'done' && r.live_undo === null,
  };
  const anyButton = Object.values(allowed).some(Boolean);

  return (
    <>
      <AppHeader variant="crumbs" crumbs={[{ label: 'responses', href: '/app/responses' }, { label: shortId(r.id) }]} />
      <main id="main" className={styles.page}>
        {isMoving(r.status) ? <Poller url={`/api/responses/${r.id}`} signature={view.signature} intervalMs={settings.RESPONSES_POLL_SECONDS * 1000} /> : null}
        <ResponderBanner state={view.responder.state} lastSeen={view.responder.last_seen_at} />
        <h1 className={styles.headline}>
          {KIND_LABEL[r.kind]}: {r.target_namespace}/{r.target_pod}
        </h1>
        <StatusBadge status={r.status} />

        <section className={styles.block} aria-labelledby="request-heading">
          <h2 id="request-heading" className="marker-muted">
            01 / Request
          </h2>
          <dl className={styles.facts}>
            <dt>asked by</dt>
            <dd>{r.requested_by_email}</dd>
            <dt>when</dt>
            <dd className={styles.mono}>{stamp(r.requested_at)} UTC</dd>
            <dt>reason</dt>
            <dd className={styles.quoted} data-testid="reason">
              {visible(r.reason)}
            </dd>
            <dt>incident</dt>
            <dd>
              <Link href={`/app/incidents/${r.incident_id}`} prefetch={false}>
                {shortId(r.incident_id)}
              </Link>
            </dd>
            {r.undo_of ? (
              <>
                <dt>undoes</dt>
                <dd>
                  <Link href={`/app/responses/${r.undo_of}`} prefetch={false}>
                    {shortId(r.undo_of)}
                  </Link>
                </dd>
              </>
            ) : null}
          </dl>
        </section>

        <PlanView request={r} />

        <section className={styles.block} aria-labelledby="decision-heading">
          <h2 id="decision-heading" className="marker-muted">
            04 / Decision
          </h2>
          {r.decided_by_email ? (
            <p data-testid="decided">
              {r.status === 'rejected' ? 'Rejected' : 'Approved'} by {r.decided_by_email}
              {r.decided_at ? ` at ${stamp(r.decided_at)} UTC` : ''}
            </p>
          ) : null}
          {r.decision_note ? (
            <p className={styles.quoted} data-testid="note">
              {visible(r.decision_note)}
            </p>
          ) : null}
          {r.result?.message ? (
            <p className={r.status === 'failed' ? styles.refusal : undefined} data-testid="result">
              {visible(r.result.message)}
            </p>
          ) : null}
          {r.result?.acknowledged ? <p data-testid="result">The incident is marked as acknowledged.</p> : null}
          {r.result?.notes?.map((n, i) => (
            <p key={i} className={styles.muted}>
              {visible(n)}
            </p>
          ))}
          {waiting && own && requireRole(session, 'admin') ? <p className={styles.muted}>{OWN_REQUEST}</p> : null}
          {waiting && expired ? <p className={styles.muted}>This request has expired.</p> : null}
          {r.live_undo ? (
            <p data-testid="live-undo">
              Undo:{' '}
              <Link href={`/app/responses/${r.live_undo.id}`} prefetch={false}>
                {shortId(r.live_undo.id)}
              </Link>{' '}
              <StatusBadge status={r.live_undo.status} />
            </p>
          ) : null}
          {anyButton ? <DecisionActions requestId={r.id} pod={r.target_pod} needsName={r.kind !== 'alert'} allowed={allowed} /> : null}
          {!anyButton && !r.decided_by_email && !r.result ? <p className={styles.muted}>{waiting ? 'Waiting for an admin who did not ask for it.' : 'No decision to make.'}</p> : null}
        </section>

        <RequestTrail rows={view.trail} />
      </main>
    </>
  );
}
