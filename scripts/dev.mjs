// `npm run dev`: runs the ingest API, the worker, the k8s watcher, (Phase 3) the
// correlator and the read API, and (Phase 4) the web app together,
// each under `tsx watch` so they restart when you edit code. Ctrl+C stops all
// of them cleanly. With no watcher kubeconfig (no cluster yet) the watcher is
// skipped with a warning, and the other two run as before.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');

const services = [
  { name: 'ingest', entry: 'services/ingest/src/server.ts' },
  { name: 'worker', entry: 'services/worker/src/main.ts' },
];

// The watcher needs its restricted kubeconfig (written by npm run k8s:up).
try {
  process.loadEnvFile('.env');
} catch {
  // no .env: the services will say what is missing
}
const kubeconfig = path.resolve(process.env.WATCHER_KUBECONFIG || '.kube/watcher.kubeconfig');
if (existsSync(kubeconfig)) {
  services.push({ name: 'k8s-watcher', entry: 'services/k8s-watcher/src/main.ts' });
} else {
  console.warn(`[dev] k8s-watcher skipped: no kubeconfig at ${kubeconfig}. Run npm run k8s:up to create the cluster and it.`);
}

// Phase 3: the correlator needs its own database role (npm run env:init, then npm run db:migrate).
if (process.env.CORRELATOR_DATABASE_URL) {
  services.push({ name: 'correlator', entry: 'services/correlator/src/main.ts' });
} else {
  console.warn('[dev] correlator skipped: CORRELATOR_DATABASE_URL is not set. Run npm run env:init, then npm run db:migrate.');
}

// Phase 5: the responder needs its database role and its OWN kubeconfig (npm run k8s:responder-creds).
const responderKubeconfig = path.resolve(process.env.RESPONDER_KUBECONFIG || '.kube/kubeshield-responder.kubeconfig');
if (process.env.RESPONDER_DATABASE_URL && existsSync(responderKubeconfig)) {
  services.push({ name: 'responder', entry: 'services/responder/src/main.ts' });
} else {
  console.warn('[dev] responder skipped: run npm run env:init, npm run db:migrate and npm run k8s:responder-creds. Requests will wait.');
}

// Phase 3: the read API connects as ks_api and needs its key (both from npm run env:init).
if (process.env.API_DATABASE_URL && process.env.API_READ_KEY) {
  services.push({ name: 'api', entry: 'services/api/src/main.ts' });
} else {
  console.warn('[dev] read API skipped: API_DATABASE_URL or API_READ_KEY is not set. Run npm run env:init, then npm run db:migrate.');
}

// Phase 4: the web app (Next.js has its own hot reload, so it runs without tsx watch).
// It needs the read API's key and its own database role (npm run env:init, then db:migrate).
if (process.env.API_READ_KEY) {
  services.push({ name: 'web', entry: 'apps/web/server.ts', watch: false });
} else {
  console.warn('[dev] web app skipped: API_READ_KEY is not set. Run npm run env:init, then npm run db:migrate.');
}

const children = services.map(({ name, entry, watch = true }) => {
  const args = watch ? [tsxCli, 'watch', '--env-file=.env', entry] : ['--env-file=.env', '--import', 'tsx', entry];
  const child = spawn(process.execPath, args, { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    console.error(`[dev] ${name} exited (${signal ?? code})`);
    // If one service dies, stop the other so you notice instead of half-running.
    stopAll();
  });
  return child;
});

let stopping = false;
function stopAll() {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  // Safety net: the services have their own 10 s / 15 s shutdown limits.
  setTimeout(() => process.exit(1), 20_000).unref();
  Promise.all(children.map((c) => new Promise((r) => (c.exitCode !== null ? r() : c.once('exit', r))))).then(() =>
    process.exit(0),
  );
}
// Ctrl+C in a terminal delivers SIGINT to the whole process group, so the children
// are already shutting down. Sending them a second signal would make tsx force-kill
// them mid-shutdown, so on SIGINT we just wait. `kill <pid>` (SIGTERM) only reaches
// this process, so that one is forwarded.
process.on('SIGINT', () => {
  stopping = true;
});
process.on('SIGTERM', stopAll);
