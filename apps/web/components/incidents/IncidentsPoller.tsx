'use client';
// Asks /api/incidents (this app's own route, never the read API) every `intervalMs`
// with the page's filter. When the answer's signature differs from what the page shows,
// it asks Next.js to re-render the page on the server (router.refresh()).
//   - pauses while the tab is hidden; polls at once when it becomes visible again
//   - after an error waits twice as long each time, up to 5 minutes, then recovers
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { POLL_EVENT, type PollDetail } from './poll-events';

const MAX_BACKOFF_MS = 5 * 60_000;

export function nextDelay(intervalMs: number, errors: number): number {
  return errors === 0 ? intervalMs : Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** errors);
}

export function IncidentsPoller({ query, signature, intervalMs }: { query: string; signature: string; intervalMs: number }) {
  const router = useRouter();
  const shown = useRef(signature);
  shown.current = signature;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let errors = 0;
    let stopped = false;
    let inFlight: AbortController | null = null;

    const announce = (d: PollDetail) => window.dispatchEvent(new CustomEvent<PollDetail>(POLL_EVENT, { detail: d }));

    async function poll() {
      timer = null;
      if (document.visibilityState === 'hidden') {
        announce({ ok: true, at: Date.now(), paused: true });
        return; // resumed by the visibilitychange handler
      }
      inFlight = new AbortController();
      try {
        const res = await fetch(`/api/incidents${query ? `?${query}` : ''}`, { cache: 'no-store', signal: inFlight.signal });
        if (res.status === 401) {
          window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
          return;
        }
        if (!res.ok) throw new Error(`status ${res.status}`);
        const body = (await res.json()) as { signature?: string };
        errors = 0;
        announce({ ok: true, at: Date.now() });
        if (typeof body.signature === 'string' && body.signature !== shown.current) {
          shown.current = body.signature;
          router.refresh();
        }
      } catch (err) {
        if (stopped || (err as Error).name === 'AbortError') return;
        errors++;
        announce({ ok: false, at: Date.now() });
      }
      if (!stopped) timer = setTimeout(poll, nextDelay(intervalMs, errors));
    }

    function onVisibility() {
      if (document.visibilityState === 'visible' && timer === null && !stopped) void poll();
      if (document.visibilityState === 'hidden' && timer !== null) {
        clearTimeout(timer);
        timer = null;
        announce({ ok: true, at: Date.now(), paused: true });
      }
    }

    timer = setTimeout(poll, intervalMs);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      inFlight?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [query, intervalMs, router]);

  return null;
}
