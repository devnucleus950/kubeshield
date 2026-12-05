// Reads one cookie from a Cookie header. Route handlers use this instead of
// next/headers, so tests can call them directly with a plain Request.
export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return v.length > 0 ? v : null;
    }
  }
  return null;
}
