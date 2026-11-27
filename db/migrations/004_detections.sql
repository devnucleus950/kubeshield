-- Detections: our judgement that an event matters, with a score and a reason.
-- One event can have several detections, or none. Suppressed ones are stored too.

CREATE TABLE detections (
  detection_id     uuid        PRIMARY KEY,
  event_id         uuid        NOT NULL REFERENCES events (event_id) ON DELETE CASCADE,
  rule_id          text        NOT NULL,
  rule_version     integer     NOT NULL,
  category         text        NOT NULL,
  stage            text        NOT NULL,              -- MITRE tactic slug, or posture
  technique        text,                              -- MITRE technique ID, only when verified
  score_base       smallint    NOT NULL,
  score_final      smallint    NOT NULL,
  severity         text        NOT NULL,
  score_breakdown  jsonb       NOT NULL DEFAULT '[]', -- [{label, delta}], so every score can be explained
  reason           text        NOT NULL,
  suppressed       boolean     NOT NULL DEFAULT false,
  suppression_id   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT detections_one_per_rule UNIQUE (event_id, rule_id),
  CONSTRAINT detections_scores CHECK (score_base BETWEEN 0 AND 100 AND score_final BETWEEN 0 AND 100),
  CONSTRAINT detections_severity CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT detections_category CHECK (category IN (
    'shell_execution', 'privileged_execution', 'suspicious_process', 'file_modification',
    'sensitive_file_access', 'suspicious_network', 'config_violation')),
  CONSTRAINT detections_stage CHECK (stage IN (
    'initial_access', 'execution', 'persistence', 'privilege_escalation', 'defense_evasion',
    'credential_access', 'discovery', 'lateral_movement', 'collection', 'command_and_control',
    'exfiltration', 'impact', 'posture')),
  CONSTRAINT detections_suppression CHECK (suppressed = (suppression_id IS NOT NULL))
);

CREATE INDEX detections_created_idx  ON detections (created_at DESC);
CREATE INDEX detections_stage_idx    ON detections (stage, created_at DESC);
CREATE INDEX detections_rule_idx     ON detections (rule_id, created_at DESC);
CREATE INDEX detections_severity_idx ON detections (severity);
