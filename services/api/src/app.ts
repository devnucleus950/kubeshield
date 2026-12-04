// Builds the read API WITHOUT listening, so tests can call it without a port.
// Order matters:
//   1. request id + one access log line (path only: never the query, headers or key);
//   2. security headers (helmet); no CORS headers at all;
//   3. GET only: every other method is 405, before anything else runs;
//   4. Cache-Control: no-store on every response;
//   5. /healthz without a key; everything under /v1 needs x-api-key;
//   6. 404 for anything else; one error handler that never sends a stack trace.
import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { requireKey } from './auth.js';
import { errorNote, HttpError } from './errors.js';
import { healthRouter, incidentsRouter, type RouteDeps } from './routes.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id: string;
      log: Logger;
    }
  }
}

export interface AppDeps extends RouteDeps {
  apiKey: string;
  logger: Logger;
}

// A client-supplied request id is reused only if it is short and boring.
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag'); // no-store: nothing to revalidate

  app.use((req: Request, res: Response, next: NextFunction) => {
    const supplied = req.header('x-request-id');
    req.id = supplied && SAFE_ID.test(supplied) ? supplied : randomUUID();
    res.setHeader('x-request-id', req.id);
    req.log = deps.logger.child({ request_id: req.id });
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      req.log.info({ method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) }, 'request');
    });
    next();
  });
  app.use(helmet());
  app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Only GET is allowed', { Allow: 'GET' });
    next();
  });

  app.use(healthRouter());
  app.use('/v1', requireKey(deps.apiKey));
  app.use(incidentsRouter(deps));

  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Not found')));
  app.use(errorHandler);
  return app;
}

const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  let e: HttpError;
  if (err instanceof HttpError) e = err;
  else if ((err as { type?: string; status?: number })?.status === 400 || (err as { type?: string })?.type === 'entity.parse.failed') {
    e = new HttpError(400, 'bad_request', 'Bad request');
  } else {
    // Unknown failure: log the class and code with the request id; tell the client nothing.
    req.log.error({ error: errorNote(err) }, 'unhandled error');
    e = new HttpError(500, 'internal_error', 'Internal server error');
  }
  for (const [name, value] of Object.entries(e.headers)) res.setHeader(name, value);
  res.setHeader('Cache-Control', 'no-store');
  const body: { error: { code: string; message: string; request_id?: string } } = { error: { code: e.code, message: e.message } };
  if (e.status >= 500) body.error.request_id = req.id;
  res.status(e.status).json(body);
};
