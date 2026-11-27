// Contract for the `detections` table (section 8.4) and the vocabulary rules use
// (section 9.1). Mirrors migration 004.

export const CATEGORIES = [
  'shell_execution',
  'privileged_execution',
  'suspicious_process',
  'file_modification',
  'sensitive_file_access',
  'suspicious_network',
  'config_violation',
] as const;
export type Category = (typeof CATEGORIES)[number];

// MITRE ATT&CK tactics as slugs, plus `posture` for configuration hygiene that is
// not an attack step. Listed in attack order, which Phase 3 relies on.
export const STAGES = [
  'initial_access',
  'execution',
  'persistence',
  'privilege_escalation',
  'defense_evasion',
  'credential_access',
  'discovery',
  'lateral_movement',
  'collection',
  'command_and_control',
  'exfiltration',
  'impact',
  'posture',
] as const;
export type Stage = (typeof STAGES)[number];

export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Severity band for a 0 to 100 score: low 0-24, medium 25-49, high 50-74, critical 75-100. */
export function severityFor(score: number): Severity {
  if (!Number.isInteger(score) || score < 0 || score > 100) {
    throw new RangeError(`score must be an integer from 0 to 100, got ${score}`);
  }
  if (score >= 75) return 'critical';
  if (score >= 50) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

/** One line of a score's explanation, e.g. { label: 'protected namespace', delta: 10 }. */
export interface ScoreContribution {
  label: string;
  delta: number;
}

/** One row of the `detections` table. */
export interface Detection {
  detection_id: string;
  event_id: string;
  rule_id: string;
  rule_version: number;
  category: Category;
  stage: Stage;
  technique: string | null;
  score_base: number;
  score_final: number;
  severity: Severity;
  score_breakdown: ScoreContribution[];
  reason: string;
  suppressed: boolean;
  suppression_id: string | null;
  created_at: string; // ISO timestamp
}
