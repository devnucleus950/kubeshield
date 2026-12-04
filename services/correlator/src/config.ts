// Settings for the correlator (and the rebuild tool, which shares them).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GroupConfig } from '@kubeshield/correlation';
import type { CorrelatorConfig } from '@kubeshield/shared';

export function groupConfig(c: CorrelatorConfig): GroupConfig {
  return {
    quietMs: c.INCIDENT_QUIET_SECONDS * 1000,
    minOpenScore: c.INCIDENT_MIN_OPEN_SCORE,
    maxDetections: c.INCIDENT_MAX_DETECTIONS,
    waitEnrichMs: c.CORRELATOR_WAIT_ENRICH_SECONDS * 1000,
    linkBackMs: c.INCIDENT_LINK_BACK_SECONDS * 1000,
  };
}

/** Every connection the Phase 3 services open gives up a statement after 10 seconds. */
export const STATEMENT_TIMEOUT_MS = 10_000;

/** Pool options shared by the correlator and the rebuild tool. */
export function poolOptions(connectionString: string, max = 4) {
  return { connectionString, max, statement_timeout: STATEMENT_TIMEOUT_MS, connectionTimeoutMillis: 5000 };
}

/** Relative file paths (SCORING_FILE, RULES_FILE) are resolved from the repository root. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export function resolveFromRoot(file: string): string {
  return path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
}
