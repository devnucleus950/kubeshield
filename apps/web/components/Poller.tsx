'use client';
// Asks one of this app's own routes every `intervalMs` and re-renders the page when the
// answer's signature changes. Pauses while the tab is hidden, backs off on errors (up to
// 5 minutes) and sends a signed-out browser to the sign-in page.
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { nextDelay } from './incidents/IncidentsPoller';

export function Poller({ url, signature, intervalMs }: { url: string; signature: string; intervalMs: number }) {
  const router = useRouter();
  const shown = useRef(signature);
  shown.current = signature;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let errors = 0;
    let stopped = false;
    const abort = new AbortController();

    async function poll() {
      timer = null;
      if (document.visibilityState === 'hidden') return;
      try {
        const res = await fetch(url, { cache: 'no-store', signal: abort.signal });
        if (res.status === 401) {
          window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
          return;
        }
        if (!res.ok) throw new Error(`status ${res.status}`);
        const body = (await res.json()) as { signature?: string };
        errors = 0;
        if (typeof body.signature === 'string' && body.signature !== shown.current) {
          shown.current = body.signature;
          router.refresh();
        }
      } catch {
        if (stopped) return;
        errors++;
      }
      if (!stopped) timer = setTimeout(poll, nextDelay(intervalMs, errors));
    }

    function onVisibility() {
      if (document.visibilityState === 'visible' && timer === null && !stopped) void poll();
    }

    timer = setTimeout(poll, intervalMs);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      abort.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [url, intervalMs, router]);

  return null;
}
