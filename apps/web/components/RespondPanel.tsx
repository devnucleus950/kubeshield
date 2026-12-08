'use client';
// The Respond button of an incident and its panel. The browser sends only the incident id,
// the action and a reason; the server works out which pod that means. There is no way to
// terminate a pod here.
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { characters, REASON_MAX, REASON_MIN, reasonOk } from '../lib/response-types';
import { respondCall } from './respond-call';
import styles from './Responses.module.css';

export function RespondPanel({ incidentId, target }: { incidentId: string; target: string | null }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<'alert' | 'isolate'>('alert');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    const r = await respondCall('/api/responses', { incidentId, kind, reason });
    if (r.ok && r.data.id) {
      router.push(`/app/responses/${r.data.id}`);
      return;
    }
    setMessage(r.ok ? null : r.message);
    setBusy(false);
  }

  return (
    <div>
      <button type="button" className={styles.primary} aria-expanded={open} aria-controls="respond-panel" onClick={() => setOpen(!open)}>
        Respond
      </button>
      {open ? (
        <form id="respond-panel" className={styles.panel} onSubmit={send}>
          <fieldset className={styles.choices}>
            <legend>Action</legend>
            <label>
              <input type="radio" name="kind" value="alert" checked={kind === 'alert'} onChange={() => setKind('alert')} />
              Alert
              <span className={styles.muted}>mark as acknowledged; the cluster is not touched</span>
            </label>
            <label>
              <input type="radio" name="kind" value="isolate" checked={kind === 'isolate'} onChange={() => setKind('isolate')} />
              Isolate pod
              <span className={styles.muted}>block new connections (open ones may survive); it keeps running</span>
            </label>
          </fieldset>
          <p>
            <span className={styles.muted}>target </span>
            <span className={styles.mono}>{target ?? 'unknown pod'}</span>
          </p>
          <label className={styles.field}>
            Reason
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={4} required aria-describedby="reason-count" />
          </label>
          <p id="reason-count" className={styles.muted}>
            {characters(reason)} / {REASON_MAX} (at least {REASON_MIN})
          </p>
          <button type="submit" className={styles.primary} disabled={busy || !reasonOk(reason)}>
            Send request
          </button>
          <p className={styles.refusal} role="status" aria-live="polite">
            {message}
          </p>
        </form>
      ) : null}
    </div>
  );
}
