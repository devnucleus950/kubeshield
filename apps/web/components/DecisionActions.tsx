'use client';
// The buttons of block 04. Which ones appear is decided on the server from the role and
// status; every one is checked again by its route and by the database.
// Approving an isolation or its undo asks for the pod name, typed exactly.
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { reasonOk } from '../lib/response-types';
import { respondCall } from './respond-call';
import styles from './Responses.module.css';

export interface Allowed {
  approve: boolean;
  reject: boolean;
  cancel: boolean;
  undo: boolean;
}

type Open = 'approve' | 'reject' | 'undo' | null;

export function DecisionActions({ requestId, pod, needsName, allowed }: { requestId: string; pod: string; needsName: boolean; allowed: Allowed }) {
  const router = useRouter();
  const [open, setOpen] = useState<Open>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function send(action: 'approve' | 'reject' | 'cancel' | 'undo', body: unknown) {
    setBusy(true);
    setMessage(null);
    const r = await respondCall(`/api/responses/${requestId}/${action}`, body);
    setBusy(false);
    if (!r.ok) setMessage(r.message);
    else if (action === 'undo' && r.data.id) router.push(`/app/responses/${r.data.id}`);
    else setOpen(null);
    router.refresh();
  }

  const toggle = (next: Open) => {
    setOpen(open === next ? null : next);
    setText('');
    setMessage(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (open === 'approve') void send('approve', { confirm: text });
    if (open === 'reject') void send('reject', { note: text });
    if (open === 'undo') void send('undo', { reason: text });
  };
  const ready = open === 'approve' ? text === pod : open === 'reject' ? text.trim() !== '' : reasonOk(text);

  return (
    <div>
      <div className={styles.buttons}>
        {allowed.approve ? (
          <button type="button" className={styles.primary} disabled={busy} aria-expanded={needsName ? open === 'approve' : undefined} onClick={() => (needsName ? toggle('approve') : void send('approve', {}))}>
            Approve
          </button>
        ) : null}
        {allowed.reject ? (
          <button type="button" className={styles.button} disabled={busy} aria-expanded={open === 'reject'} onClick={() => toggle('reject')}>
            Reject
          </button>
        ) : null}
        {allowed.cancel ? (
          <button type="button" className={styles.button} disabled={busy} onClick={() => void send('cancel', {})}>
            Cancel request
          </button>
        ) : null}
        {allowed.undo ? (
          <button type="button" className={styles.button} disabled={busy} aria-expanded={open === 'undo'} onClick={() => toggle('undo')}>
            Request undo
          </button>
        ) : null}
      </div>
      {open ? (
        <form className={styles.panel} onSubmit={submit}>
          {open === 'approve' ? (
            <label className={styles.field}>
              <span>
                Type the pod name <code>{pod}</code> to confirm
              </span>
              <input value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} autoFocus />
            </label>
          ) : (
            <label className={styles.field}>
              {open === 'reject' ? 'Why is it rejected?' : 'Why undo it? (10 to 500 characters)'}
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} autoFocus />
            </label>
          )}
          <button type="submit" className={styles.primary} disabled={busy || !ready}>
            {open === 'approve' ? 'Confirm approval' : open === 'reject' ? 'Confirm rejection' : 'Send undo request'}
          </button>
        </form>
      ) : null}
      <p className={styles.refusal} role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}
