// Text that came from the cluster, made safe to store, log and show: no control or
// invisible characters, nothing that looks like a token, and a length limit.
export function clean(text: unknown, max = 500): string {
  return String(text ?? '')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .slice(0, max);
}
