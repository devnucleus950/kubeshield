import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Origin } from '@kubeshield/shared';
import { HttpError } from '../errors.js';

// Constant-time comparison: hash both sides to equal length first, so neither
// the timing nor the length of the real key leaks.
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export interface ApiKeys {
  /** Runtime senders: Falco and the simulator. */
  runtime: string;
  /** The k8s watcher. Omit to accept the runtime key only. */
  watcher?: string;
}

/** Which sender a key belongs to, or null. Both keys are always compared, so timing says nothing. */
export function originForKey(given: string | undefined, keys: ApiKeys): Origin | null {
  if (!given) return null;
  const runtime = safeEqual(given, keys.runtime);
  const watcher = keys.watcher !== undefined && safeEqual(given, keys.watcher);
  if (runtime) return 'runtime';
  if (watcher) return 'k8s-watch';
  return null;
}

/**
 * Checks x-api-key and records the event origin in res.locals.origin.
 * The origin comes from WHICH key was used, never from the request body.
 */
export function apiKey(keys: ApiKeys) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = originForKey(req.header('x-api-key'), keys);
    // Same response for "missing" and "wrong": no hint about which.
    if (!origin) throw new HttpError(401, 'unauthorized', 'Missing or invalid API key');
    res.locals.origin = origin;
    next();
  };
}
