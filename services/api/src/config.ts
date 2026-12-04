// Settings and connection options for the read API.
import { isIP } from 'node:net';

/** Every connection the Phase 3 services open gives up a statement after 10 seconds. */
export const STATEMENT_TIMEOUT_MS = 10_000;

export function poolOptions(connectionString: string, max = 4) {
  return { connectionString, max, statement_timeout: STATEMENT_TIMEOUT_MS, connectionTimeoutMillis: 5000 };
}

/** Default page size for GET /v1/incidents (clamped by API_MAX_LIMIT). */
export const DEFAULT_LIMIT = 50;

/**
 * True for addresses only this machine can reach: 127.0.0.0/8, ::1 and the
 * IPv4-mapped form of 127.x. A hostname (even "localhost") is not trusted to be loopback.
 */
export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(h) === 4) return h.startsWith('127.');
  if (isIP(h) === 6) return h === '::1' || h.startsWith('::ffff:127.');
  return false;
}
