// Pure: does a NetworkPolicy's podSelector select a pod with these labels, and would it
// leave traffic open after isolation? NetworkPolicies only ever ALLOW, so any other policy
// with a rule that selects the pod keeps that traffic flowing past our deny-all.
import type { LabelSelector, PolicyInfo } from './cluster.js';

/** All requirements must hold. An empty selector selects every pod in the namespace. */
export function selects(selector: LabelSelector, labels: Readonly<Record<string, string>>): boolean {
  const has = (key: string) => Object.hasOwn(labels, key);
  for (const [key, value] of Object.entries(selector.matchLabels ?? {})) {
    if (!has(key) || labels[key] !== value) return false;
  }
  for (const e of selector.matchExpressions ?? []) {
    const values = e.values ?? [];
    switch (e.operator) {
      case 'In':
        if (!has(e.key) || !values.includes(labels[e.key]!)) return false;
        break;
      case 'NotIn': // a pod without the key matches
        if (has(e.key) && values.includes(labels[e.key]!)) return false;
        break;
      case 'Exists':
        if (!has(e.key)) return false;
        break;
      case 'DoesNotExist':
        if (has(e.key)) return false;
        break;
      default:
        break; // an operator we do not know: assume it matches, so we refuse rather than guess
    }
  }
  return true;
}

/**
 * The names of policies that would still allow some traffic to or from the pod once it has
 * `labelsAfter` (its labels including the quarantine label).
 */
export function allowingPolicies(policies: readonly PolicyInfo[], labelsAfter: Readonly<Record<string, string>>, ownName: string): string[] {
  return policies
    .filter((p) => p.name !== ownName && (p.ingressRules > 0 || p.egressRules > 0) && selects(p.podSelector, labelsAfter))
    .map((p) => p.name)
    .sort();
}
