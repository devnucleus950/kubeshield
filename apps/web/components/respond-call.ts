// POSTs to this app's response routes from the browser. Only the fields shown are sent.
export async function respondCall(path: string, body: unknown): Promise<{ ok: true; data: { id?: string } } | { ok: false; message: string }> {
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.status === 401) {
      window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`);
      return { ok: false, message: 'Sign in again.' };
    }
    const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    return res.ok ? { ok: true, data } : { ok: false, message: data.error?.message ?? 'That did not work. Try again.' };
  } catch {
    return { ok: false, message: 'That did not work. Try again.' };
  }
}
