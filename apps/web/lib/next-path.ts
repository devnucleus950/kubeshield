// Where to go after sign-in (`/login?next=...`). Only a path inside the signed-in app is
// accepted; anything else (another host, //host, /\host, encoded tricks, control
// characters, a non-/app path) falls back to the incidents list. No open redirect.
export const DEFAULT_AFTER_LOGIN = '/app/incidents';

export function safeNext(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return DEFAULT_AFTER_LOGIN;
  // Must be an absolute path, not protocol-relative, with no backslashes or control characters.
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return DEFAULT_AFTER_LOGIN;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return DEFAULT_AFTER_LOGIN;
  }
  if (decoded.startsWith('//') || decoded.includes('\\') || /[\u0000-\u001f\u007f]/.test(decoded)) return DEFAULT_AFTER_LOGIN;
  // Resolve against a placeholder origin: it must stay on that origin and inside /app.
  const base = 'http://ks.invalid';
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return DEFAULT_AFTER_LOGIN;
  }
  if (url.origin !== base) return DEFAULT_AFTER_LOGIN;
  if (url.pathname !== '/app' && !url.pathname.startsWith('/app/')) return DEFAULT_AFTER_LOGIN;
  return `${url.pathname}${url.search}`;
}
