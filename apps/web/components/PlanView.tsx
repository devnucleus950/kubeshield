// Blocks 02 and 03 of a request: the plan in plain words with the exact objects as JSON,
// and the cluster's dry-run verdict on each call.
import { visible } from '../lib/response-format';
import type { RequestDetail } from '../lib/responses';
import styles from './Responses.module.css';

export function PlanView({ request }: { request: RequestDetail }) {
  const { plan, dry_run: dry, plan_error: error, status } = request;
  const waiting = status === 'planning' ? 'The responder is working this out.' : 'Nothing was planned.';
  return (
    <>
      <section className={styles.block} aria-labelledby="plan-heading">
        <h2 id="plan-heading" className="marker-muted">
          02 / Plan
        </h2>
        {error ? (
          <p className={styles.refusal} data-testid="plan-error">
            {visible(error.message)}
          </p>
        ) : null}
        {plan ? (
          <>
            <ol className={styles.steps} data-testid="plan-steps">
              {(plan.steps ?? []).map((s, i) => (
                <li key={i}>{visible(s)}</li>
              ))}
            </ol>
            {(plan.objects ?? []).map((o, i) => (
              <figure key={i} className={styles.object}>
                <figcaption>{o.title}</figcaption>
                <pre tabIndex={0} aria-label={o.title}>
                  {JSON.stringify(o.body, null, 2)}
                </pre>
              </figure>
            ))}
          </>
        ) : error ? null : (
          <p className={styles.muted}>{waiting}</p>
        )}
      </section>

      <section className={styles.block} aria-labelledby="dry-heading">
        <h2 id="dry-heading" className="marker-muted">
          03 / Dry run
        </h2>
        {dry?.skipped ? (
          <p className={styles.muted}>Skipped: {dry.reason}.</p>
        ) : dry?.calls?.length ? (
          <ul className={styles.calls} data-testid="dry-run">
            {dry.calls.map((c, i) => (
              <li key={i} data-ok={c.ok}>
                <span className={styles.verdict}>{c.ok ? 'accepted' : 'refused'}</span>
                <span className={styles.mono}>
                  {c.verb} {c.resource} {c.name}
                </span>
                <span className={styles.muted}>
                  {c.status ?? 'no answer'} · {visible(c.message)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>{status === 'planning' ? 'Not run yet.' : 'No dry run was made.'}</p>
        )}
      </section>
    </>
  );
}
