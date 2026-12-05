// Starts the web app on WEB_HOST:WEB_PORT (127.0.0.1:3000 by default) through Next.js's
// documented custom-server API. Why a custom server instead of `next start`:
//   1. It binds exactly where WEB_ORIGIN says and FAILS with a clear message if the port
//      is taken (next would not silently move, but the message is ours and early).
//   2. It writes the TCP peer address into a private request header (x-ks-peer),
//      overwriting anything the client sent. Next.js gives route handlers no socket, and
//      X-Forwarded-For is whatever the client typed. login_attempts.ip stores this value.
// Settings are checked before anything starts; a bad .env stops here.
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import next from 'next';
import { checkWebEnv } from './lib/env-schema';
import { PEER_HEADER } from './lib/peer';

const checked = checkWebEnv(process.env);
if (!checked.ok) {
  console.error(`Invalid configuration. Fix these in .env (see .env.example):\n${checked.lines.join('\n')}`);
  process.exit(1);
}
const env = checked.env;
const dev = process.env.NODE_ENV !== 'production';
const dir = path.dirname(fileURLToPath(import.meta.url));

const expected = new URL(env.WEB_ORIGIN);
if (expected.hostname !== env.WEB_HOST || Number(expected.port || (expected.protocol === 'https:' ? 443 : 80)) !== env.WEB_PORT) {
  console.warn(`[web] WEB_ORIGIN (${env.WEB_ORIGIN}) does not match WEB_HOST:WEB_PORT (${env.WEB_HOST}:${env.WEB_PORT}); sign-in will be refused by the Origin check.`);
}

const app = next({ dev, dir, hostname: env.WEB_HOST, port: env.WEB_PORT });
const handle = app.getRequestHandler();

const server = createServer((req, res) => {
  // Never trust a client-supplied value for this header: replace it with the socket's.
  delete req.headers[PEER_HEADER];
  req.headers[PEER_HEADER] = req.socket.remoteAddress ?? 'unknown';
  void handle(req, res);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[web] port ${env.WEB_PORT} on ${env.WEB_HOST} is already in use. Stop the other process (or change WEB_PORT and WEB_ORIGIN together).`);
  } else {
    console.error(`[web] cannot listen: ${err.code ?? err.name}`);
  }
  process.exit(1);
});

await app.prepare();
server.listen(env.WEB_PORT, env.WEB_HOST, () => {
  console.log(`[web] listening on ${env.WEB_ORIGIN} (${dev ? 'development' : 'production'})`);
});

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 5000).unref();
  server.close(() => process.exit(0));
  server.closeIdleConnections();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
