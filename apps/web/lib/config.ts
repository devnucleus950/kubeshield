// The web app's server-side settings, validated on first use (not at import, so
// `next build` needs no secrets).
import 'server-only';
import { z } from 'zod';
import { webEnvSchema, type WebEnv } from './env-schema';

let cached: WebEnv | null = null;

export function webConfig(): WebEnv {
  if (!cached) cached = webEnvSchema.parse(process.env);
  return cached;
}

const apiSchema = z.object({
  WEB_API_URL: z.url().default('http://127.0.0.1:4100'),
  // Same rule as the read API itself: at least 32 random bytes as hex.
  API_READ_KEY: z.string().regex(/^[0-9a-f]{64,}$/, 'must be at least 64 hex characters (npm run env:init generates it)'),
});

let api: z.infer<typeof apiSchema> | null = null;

/** WEB_API_URL and API_READ_KEY. Read on the server only; never logged. */
export function apiSettings(): z.infer<typeof apiSchema> {
  if (!api) {
    const r = apiSchema.safeParse(process.env);
    // Name the setting, never the value.
    if (!r.success) throw new Error(`Invalid web app setting: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    api = r.data;
  }
  return api;
}

const positive = z.coerce.number().int().positive();
const authSchema = z.object({
  WEB_DATABASE_URL: z.string().min(1),
  SESSION_TTL_HOURS: positive.max(24 * 30).default(12),
  SESSION_IDLE_MINUTES: positive.default(120),
  LOGIN_MAX_FAILURES: positive.max(100).default(5),
  LOGIN_WINDOW_MINUTES: positive.max(24 * 60).default(15),
  LOGIN_IP_MAX_FAILURES: positive.max(10_000).default(20),
  // Failures across ALL emails that log a warning. It never refuses anyone.
  LOGIN_GLOBAL_WARN_FAILURES: positive.max(100_000).default(200),
  INCIDENTS_POLL_SECONDS: positive.max(3600).default(10),
});
export type AuthSettings = z.infer<typeof authSchema>;

let auth: AuthSettings | null = null;

/** Sign-in and session settings. Names the bad setting, never its value. */
export function authSettings(): AuthSettings {
  if (!auth) {
    const r = authSchema.safeParse(process.env);
    if (!r.success) throw new Error(`Invalid web app setting: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    auth = r.data;
  }
  return auth;
}

const responseSchema = z.object({
  // Must match the responder's: a request older than this can no longer be approved.
  RESPONSE_REQUEST_TTL_MINUTES: positive.max(24 * 60).default(30),
  RESPONSES_POLL_SECONDS: positive.max(60).default(3),
});

let response: z.infer<typeof responseSchema> | null = null;

export function responseSettings(): z.infer<typeof responseSchema> {
  if (!response) {
    const r = responseSchema.safeParse(process.env);
    if (!r.success) throw new Error(`Invalid web app setting: ${r.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    response = r.data;
  }
  return response;
}

/** Tests change settings between cases. */
export function resetSettingsForTests(): void {
  cached = null;
  api = null;
  auth = null;
  response = null;
}
