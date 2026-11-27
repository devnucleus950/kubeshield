// Suppressions (section 9.5): scoped, expiring exceptions. A suppressed
// detection is still stored, marked suppressed, so nothing is silently hidden.
import type { SuppressionDef } from './schema.js';

const DAY_MS = 86_400_000;

export interface CompiledSuppression {
  id: string;
  ruleIds: ReadonlySet<string>;
  scope: Readonly<Pick<SuppressionDef['scope'], 'namespace' | 'workload_name' | 'image'>>;
  expiresOn: string; // the date as written
  /** First moment it no longer applies: the end of expires_at (UTC). */
  endsAt: number;
}

export interface SuppressionTarget {
  namespace: string | null;
  workload_name: string | null;
  image: string | null;
}

export function compileSuppression(def: SuppressionDef): CompiledSuppression {
  return {
    id: def.id,
    ruleIds: new Set(def.rule_ids),
    scope: def.scope,
    expiresOn: def.expires_at,
    endsAt: Date.parse(`${def.expires_at}T00:00:00Z`) + DAY_MS,
  };
}

/** Valid up to and including its expires_at day, in UTC. */
export function isActive(s: CompiledSuppression, now: Date): boolean {
  return now.getTime() < s.endsAt;
}

function scopeMatches(s: CompiledSuppression, target: SuppressionTarget): boolean {
  // Every key the scope names must equal the event's value. A missing value never matches.
  for (const key of ['namespace', 'workload_name', 'image'] as const) {
    const wanted = s.scope[key];
    if (wanted !== undefined && target[key] !== wanted) return false;
  }
  return true;
}

/** The first active suppression that covers this rule and event, or null. Checked with the current clock. */
export function findSuppression(
  suppressions: readonly CompiledSuppression[],
  ruleId: string,
  target: SuppressionTarget,
  now: Date,
): CompiledSuppression | null {
  return suppressions.find((s) => s.ruleIds.has(ruleId) && isActive(s, now) && scopeMatches(s, target)) ?? null;
}
