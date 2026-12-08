// Which address a request came from, for the per-IP sign-in limit. Pure.
// The socket peer (server.ts writes it) is the truth. X-Forwarded-For is text anyone can
// type, so it is read ONLY when the peer is a proxy listed in WEB_TRUSTED_PROXIES.
import { isIP } from 'node:net';

/** Lower-cased, with the IPv4-mapped form (::ffff:127.0.0.1) turned back into IPv4. */
export function normaliseIp(ip: string): string {
  const s = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return mapped ? mapped[1]! : s;
}

/**
 * From a trusted proxy: walk X-Forwarded-For from the right (each proxy appends the
 * address it saw) and take the first one that is not itself a trusted proxy. Anything
 * unreadable on the way falls back to the peer.
 */
export function clientAddress(peer: string | null, forwardedFor: string | null, trusted: readonly string[]): string {
  const direct = peer ? normaliseIp(peer) : 'unknown';
  if (!forwardedFor || !trusted.includes(direct)) return direct;
  const hops = forwardedFor.split(',').map(normaliseIp);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (!isIP(hop)) return direct;
    if (!trusted.includes(hop)) return hop;
  }
  return direct;
}
