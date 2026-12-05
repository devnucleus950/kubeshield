'use client';
// "● live · viewer · updated 4s ago" in the header. Listens to the poller's events.
// When a poll fails the dot turns tangerine and the text says it keeps trying.
import { useEffect, useState } from 'react';
import { POLL_EVENT, type PollDetail } from './poll-events';
import styles from './LiveStatus.module.css';

export function LiveStatus({ role, initialOk = true }: { role: string; initialOk?: boolean }) {
  const [last, setLast] = useState<PollDetail | null>(null);
  const [now, setNow] = useState<number>(0);
  const [loadedAt] = useState(() => Date.now());

  useEffect(() => {
    const onPoll = (e: Event) => setLast((e as CustomEvent<PollDetail>).detail);
    window.addEventListener(POLL_EVENT, onPoll);
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.removeEventListener(POLL_EVENT, onPoll);
      clearInterval(tick);
    };
  }, []);

  const ok = last ? last.ok : initialOk;
  const since = Math.max(0, Math.round(((now || loadedAt) - (last?.at ?? loadedAt)) / 1000));
  const note = !ok ? 'could not update · retrying' : last?.paused ? 'paused' : now ? `updated ${since}s ago` : null;
  return (
    <span className={styles.live} data-testid="live-status" data-ok={ok}>
      <span className="live-dot" data-state={ok ? 'ok' : 'error'} aria-hidden="true" />
      <span>{ok ? 'live' : 'offline'}</span>
      <span className={styles.sep} aria-hidden="true">
        ·
      </span>
      <span>{role}</span>
      {note ? (
        <span className={styles.note} aria-live="polite">
          {note}
        </span>
      ) : null}
    </span>
  );
}
