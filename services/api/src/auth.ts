// x-api-key on everything under /v1. The key is read only from that header (never
// from the URL), compared in constant time, and never logged.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { HttpError } from './errors.js';

/** Constant-time comparison: both sides are hashed to equal length first, so neither timing nor length leaks. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export const UNAUTHORIZED = new HttpError(401, 'unauthorized', 'Missing or invalid API key');

export function requireKey(key: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const given = req.header('x-api-key');
    // One response for "missing" and "wrong": no hint about which.
    if (!given || !safeEqual(given, key)) throw UNAUTHORIZED;
    next();
  };
}
