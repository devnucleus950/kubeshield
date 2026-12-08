// The web app's settings, checked with zod. Pure: no secrets are read here, and
// nothing imports `server-only`, so the custom server (plain Node) can use it too.
// lib/config.ts wraps it for the app's server code.
import { isIP } from 'node:net';
import { z } from 'zod';
import { normaliseIp } from './client-ip';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();

export const webEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WEB_HOST: z.string().min(1).default('127.0.0.1'),
  WEB_PORT: port.default(3000),
  // The app's own origin: every POST, PATCH and DELETE must carry exactly this Origin.
  WEB_ORIGIN: z
    .url()
    .default('http://127.0.0.1:3000')
    .refine((u) => URL.canParse(u) && new URL(u).origin === u, 'must be an origin only, like http://127.0.0.1:3000 (no path, no trailing slash)'),
  // Proxy addresses whose X-Forwarded-For is believed, comma separated. Empty: believe none.
  WEB_TRUSTED_PROXIES: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean).map(normaliseIp))
    .refine((list) => list.every((ip) => isIP(ip) !== 0), 'must be IP addresses separated by commas (no ranges, no names)'),
});

export type WebEnv = z.infer<typeof webEnvSchema>;
export { positiveInt };

/** Checks the settings; returns readable lines instead of throwing. */
export function checkWebEnv(env: Record<string, string | undefined>): { ok: true; env: WebEnv } | { ok: false; lines: string[] } {
  const r = webEnvSchema.safeParse(env);
  if (r.success) return { ok: true, env: r.data };
  return {
    ok: false,
    lines: r.error.issues.map((i) => `  - ${i.path.join('.') || '(config)'}: ${i.message}${env[String(i.path[0])] === undefined ? ' (not set)' : ''}`),
  };
}
