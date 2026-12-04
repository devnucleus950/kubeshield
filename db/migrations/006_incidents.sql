-- Phase 3 results: incidents, their links to detections, their process trees and
-- their risk breakdowns. Everything here is DERIVED from events and detections:
-- the rebuild tool (npm run correlate:rebuild) can empty these tables and fill
-- them again. Events and detections are never changed by Phase 3.

CREATE TABLE incidents (
  id                    uuid        PRIMARY KEY,           -- assigned by the correlator's store
  scope                 text        NOT NULL DEFAULT 'pod', -- always pod in Phase 3
  -- copied at creation, so the incident survives the pod being deleted
  pod_uid               text        NOT NULL,
  namespace             text,
  pod_name              text,
  workload_kind         text,
  workload_name         text,
  status                text        NOT NULL,
  first_event_time      timestamptz NOT NULL,
  last_event_time       timestamptz NOT NULL,
  first_detection_id    uuid        NOT NULL,              -- earliest member by (event time, id)
  detection_count       integer     NOT NULL,
  dropped_count         integer     NOT NULL DEFAULT 0,    -- links not stored because of the cap
  stages                text[]      NOT NULL,              -- distinct stages, in stage order
  peak_score            integer     NOT NULL,
  risk_score            integer     NOT NULL,
  risk_band             text        NOT NULL,
  title                 text        NOT NULL,
  summary               text        NOT NULL,
  explanation           jsonb       NOT NULL,
  tree_truncated        boolean     NOT NULL DEFAULT false,
  merged_into           uuid        REFERENCES incidents (id) ON DELETE CASCADE,
  previous_incident_id  uuid        REFERENCES incidents (id) ON DELETE SET NULL,
  reopen_count          integer     NOT NULL DEFAULT 0,
  logic_version         text        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  closed_at             timestamptz,
  CONSTRAINT incidents_scope CHECK (scope IN ('pod')),
  CONSTRAINT incidents_status CHECK (status IN ('open', 'closed')),
  CONSTRAINT incidents_band CHECK (risk_band IN ('low', 'medium', 'high', 'critical')),
  CONSTRAINT incidents_scores CHECK (risk_score BETWEEN 0 AND 100 AND peak_score BETWEEN 0 AND 100),
  CONSTRAINT incidents_counts CHECK (detection_count >= 0 AND dropped_count >= 0 AND reopen_count >= 0),
  CONSTRAINT incidents_times CHECK (first_event_time <= last_event_time),
  CONSTRAINT incidents_merged_closed CHECK (merged_into IS NULL OR status = 'closed'),
  CONSTRAINT incidents_not_self CHECK (merged_into IS DISTINCT FROM id AND previous_incident_id IS DISTINCT FROM id)
);

CREATE INDEX incidents_status_time_idx ON incidents (status, last_event_time);
CREATE INDEX incidents_pod_time_idx    ON incidents (pod_uid, last_event_time);

-- A detection belongs to at most one incident.
CREATE TABLE incident_detections (
  detection_id  uuid PRIMARY KEY REFERENCES detections (detection_id) ON DELETE CASCADE,
  incident_id   uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE
);

CREATE INDEX incident_detections_incident_idx ON incident_detections (incident_id);

-- One row per process tree node. The whole tree is replaced whenever its incident changes.
CREATE TABLE incident_processes (
  incident_id      uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  node_id          integer     NOT NULL,             -- numbers the nodes within one incident
  container_id     text,
  pid              integer     NOT NULL,             -- container PID namespace when the event has proc.vpid
  generation       integer     NOT NULL,             -- 0, then +1 each time the pid is reused
  parent_node_id   integer,
  parent_pid       integer,
  parent_missing   boolean     NOT NULL DEFAULT false,
  stub             boolean     NOT NULL DEFAULT false, -- inferred from another event's parent fields
  is_root          boolean     NOT NULL DEFAULT false,
  name             text,
  parent_name      text,
  exe_path         text,
  cmdline          text,
  first_seen       timestamptz NOT NULL,
  last_seen        timestamptz NOT NULL,
  detection_count  integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (incident_id, node_id),
  CONSTRAINT incident_processes_cmdline_cap CHECK (char_length(cmdline) <= 4096),
  CONSTRAINT incident_processes_generation CHECK (generation >= 0)
);

CREATE INDEX incident_processes_incident_idx ON incident_processes (incident_id);

-- One row per line of the risk breakdown. Rows before `clamp` add up to the raw total.
CREATE TABLE incident_risk_factors (
  incident_id  uuid    NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  position     integer NOT NULL,
  factor_key   text    NOT NULL,
  label        text    NOT NULL,
  points       integer NOT NULL,
  detail       jsonb   NOT NULL DEFAULT '{}',
  PRIMARY KEY (incident_id, position),
  CONSTRAINT incident_risk_factors_key CHECK (factor_key IN ('base', 'stage_spread', 'progression', 'repeat', 'posture', 'clamp'))
);
