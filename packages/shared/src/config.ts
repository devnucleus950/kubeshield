// Config comes from environment variables and is validated at startup.
// A missing or malformed variable stops the process with a clear message
// instead of failing mysteriously later.
import { z } from 'zod';
import { FORBIDDEN_RESPONSE_NAMESPACES, isDns1123Label } from './responses.js';

const common = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Optional prefix for stream names. Tests set it so they never touch dev data.
  STREAM_PREFIX: z.string().default(''),
};

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();
const apiKey = z.string().min(16, 'must be at least 16 characters (use: openssl rand -hex 32)');

// A comma-separated list such as "payments,platform" becomes ['payments', 'platform'].
// Spaces around items are ignored; an empty string gives an empty list.
const csvList = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s) =>
      s
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );

// The two rule files the worker reads. Relative paths are resolved from the
// repository root (where npm run dev and the scripts start).
const ruleFiles = {
  RULES_FILE: z.string().min(1).default('rules/detections.yaml'),
  SUPPRESSIONS_FILE: z.string().min(1).default('rules/suppressions.yaml'),
};

export const ingestConfigSchema = z
  .object({
    ...common,
    INGEST_HOST: z.string().default('127.0.0.1'), // bound to loopback so only this machine can reach it
    INGEST_PORT: port.default(4000),
    INGEST_API_KEY: apiKey, // runtime senders: Falco and the simulator
    INGEST_WATCHER_KEY: apiKey, // the k8s watcher only; may send nothing but `K8S Config:` events
    REDIS_URL: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    STREAM_MAXLEN: positiveInt.default(100_000),
  })
  // The key used decides an event's origin, so the two keys must never be the same.
  .refine((c) => c.INGEST_API_KEY !== c.INGEST_WATCHER_KEY, {
    path: ['INGEST_WATCHER_KEY'],
    message: 'must differ from INGEST_API_KEY',
  });

export const workerConfigSchema = z.object({
  ...common,
  REDIS_URL: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  WORKER_BATCH_SIZE: positiveInt.max(1000).default(50),
  WORKER_MAX_DELIVERIES: positiveInt.default(5),
  // Tuning knobs. The defaults match the spec; drills and tests shorten them.
  WORKER_BLOCK_MS: positiveInt.default(5000), // how long a read waits when the stream is empty
  WORKER_RECLAIM_IDLE_MS: z.coerce.number().int().min(0).default(60_000), // a message idle this long is taken over
  WORKER_RECLAIM_INTERVAL_MS: positiveInt.default(30_000), // how often the reclaim job runs
  ...ruleFiles,
  // How often the worker checks the rule files for changes (hot reload).
  WORKER_RULES_POLL_MS: positiveInt.default(5000),
  // How often the backfill job looks for late enrichment and missed detections.
  WORKER_BACKFILL_INTERVAL_MS: positiveInt.default(30_000),
  // Detections in these namespaces get the "protected namespace" score modifier.
  PROTECTED_NAMESPACES: csvList('payments,platform'),
});

export const watcherConfigSchema = z.object({
  ...common,
  // The restricted, read-only kubeconfig from `npm run k8s:watcher-kubeconfig`.
  // Never your admin kubeconfig.
  WATCHER_KUBECONFIG: z.string().min(1).default('.kube/watcher.kubeconfig'),
  INGEST_URL: z.url().default('http://127.0.0.1:4000'),
  INGEST_WATCHER_KEY: apiKey,
  DATABASE_URL: z.string().min(1),
  // Configuration checks are skipped here because kind's own components run
  // privileged on purpose. Pods in these namespaces are still stored.
  CONFIG_CHECK_SKIP_NAMESPACES: csvList('kube-system,kube-public,kube-node-lease,local-path-storage'),
});

export const inspectConfigSchema = z.object({
  ...common,
  DATABASE_URL: z.string().min(1),
  // replay re-runs the current rules, exactly as the worker would
  ...ruleFiles,
  PROTECTED_NAMESPACES: csvList('payments,platform'),
});

export const simulatorConfigSchema = z.object({
  ...common,
  INGEST_PORT: port.default(4000),
  INGEST_API_KEY: z.string().min(1, 'is required so the simulator can authenticate'),
});

// ---- Phase 3 ----

// The correlator and the rebuild tool connect as ks_correlator: they can read the
// evidence tables and write only the Phase 3 result tables.
const correlation = {
  CORRELATOR_DATABASE_URL: z.string().min(1),
  CORRELATOR_POLL_MS: positiveInt.default(2000), // how often it looks for detections without an outcome
  CORRELATOR_BATCH_SIZE: positiveInt.max(10_000).default(200), // detections handled per pass
  CORRELATOR_WAIT_ENRICH_SECONDS: z.coerce.number().int().min(0).default(600), // wait for Phase 2 backfill
  CORRELATOR_MAX_ATTEMPTS: positiveInt.default(5), // failures on one detection before skipped_error
  INCIDENT_QUIET_SECONDS: positiveInt.default(900), // silence on a pod before its incident closes
  INCIDENT_MIN_OPEN_SCORE: z.coerce.number().int().min(0).max(100).default(25), // lowest score that may start one
  INCIDENT_LINK_BACK_SECONDS: z.coerce.number().int().min(0).default(3600),
  INCIDENT_MAX_DETECTIONS: positiveInt.default(5000), // links stored per incident; extras are counted
  SCORING_FILE: z.string().min(1).default('rules/scoring.yaml'),
  // Rule names for the explanations come from the rule catalogue.
  ...ruleFiles,
};

export const correlatorConfigSchema = z.object({ ...common, ...correlation });

export const rebuildConfigSchema = z.object({ ...common, ...correlation });

// At least 32 random bytes as hex: `npm run env:init` generates it.
const readKey = z.string().regex(/^[0-9a-f]{64,}$/, 'must be at least 64 hex characters (32 random bytes: openssl rand -hex 32)');

export const apiConfigSchema = z.object({
  ...common,
  API_DATABASE_URL: z.string().min(1), // the SELECT-only ks_api role
  API_HOST: z.string().min(1).default('127.0.0.1'), // loopback unless deliberately changed
  API_PORT: port.default(4100),
  API_READ_KEY: readKey,
  API_MAX_LIMIT: positiveInt.max(1000).default(200),
});

export type CorrelatorConfig = z.infer<typeof correlatorConfigSchema>;
export type RebuildConfig = z.infer<typeof rebuildConfigSchema>;
export type ApiConfig = z.infer<typeof apiConfigSchema>;

export type IngestConfig = z.infer<typeof ingestConfigSchema>;
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
export type SimulatorConfig = z.infer<typeof simulatorConfigSchema>;
export type WatcherConfig = z.infer<typeof watcherConfigSchema>;
export type InspectConfig = z.infer<typeof inspectConfigSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function parseConfig<S extends z.ZodType>(
  schema: S,
  env: Record<string, string | undefined> = process.env,
): z.infer<S> {
  const result = schema.safeParse(env);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => {
    const name = i.path.join('.') || '(config)';
    const missing = env[name] === undefined ? ' (not set)' : '';
    return `  - ${name}: ${i.message}${missing}`;
  });
  throw new ConfigError(
    `Invalid configuration. Fix these in .env (see .env.example):\n${lines.join('\n')}`,
  );
}

// Entry points call this: print the problem and exit instead of a stack trace.
export function loadConfigOrExit<S extends z.ZodType>(schema: S): z.infer<S> {
  try {
    return parseConfig(schema);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

// Same server, different database name. Used by tests (kubeshield_test).
export function withDatabase(databaseUrl: string, dbName: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

// Phase 5: the responder. The namespace list is a safety boundary, so it is strict.
export const responderConfigSchema = z.object({
  ...common,
  RESPONDER_DATABASE_URL: z.string().min(1),
  RESPONDER_KUBECONFIG: z.string().min(1).default('.kube/kubeshield-responder.kubeconfig'),
  // Off by default. Only the exact string "true" turns execution on.
  RESPONSE_EXECUTE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  RESPONSE_NAMESPACES: csvList('payments,batch,platform,legacy')
    .refine((list) => list.length > 0, 'must name at least one namespace')
    .refine((list) => list.every(isDns1123Label), 'must be namespace names separated by commas')
    .refine(
      (list) => !list.some((n) => (FORBIDDEN_RESPONSE_NAMESPACES as readonly string[]).includes(n)),
      `may never contain ${FORBIDDEN_RESPONSE_NAMESPACES.join(', ')}`,
    ),
  RESPONSE_REQUEST_TTL_MINUTES: positiveInt.max(24 * 60).default(30),
  RESPONSE_APPROVED_MAX_AGE_MINUTES: positiveInt.max(60).default(5),
  RESPONDER_POLL_MS: positiveInt.min(200).max(60_000).default(2000),
  RESPONDER_STALE_EXECUTING_SECONDS: positiveInt.min(5).max(3600).default(60),
});
export type ResponderConfig = z.infer<typeof responderConfigSchema>;
