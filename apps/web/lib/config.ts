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
