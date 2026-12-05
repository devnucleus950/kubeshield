// The web app's server-side settings, validated once on first use.
import 'server-only';
import { webEnvSchema, type WebEnv } from './env-schema';

let cached: WebEnv | null = null;

export function webConfig(): WebEnv {
  if (!cached) cached = webEnvSchema.parse(process.env);
  return cached;
}
