-- The correlator's work queue: a detection with no row here has not been looked
-- at yet. "No outcome yet" cannot skip a detection whose transaction committed
-- late, which a "last id seen" marker would.

CREATE TABLE detection_outcomes (
  detection_id  uuid        PRIMARY KEY REFERENCES detections (detection_id) ON DELETE CASCADE,
  outcome       text        NOT NULL,
  -- Deleting an incident (the rebuild tool does) puts its detections back in the queue.
  incident_id   uuid        REFERENCES incidents (id) ON DELETE CASCADE,
  note          text,                                -- short reason; never a command line
  decided_at    timestamptz NOT NULL,                -- wall-clock time of the decision
  CONSTRAINT detection_outcomes_outcome CHECK (outcome IN (
    'linked', 'skipped_low', 'skipped_posture', 'skipped_unenriched', 'skipped_cap',
    'skipped_error', 'skipped_suppressed')),
  CONSTRAINT detection_outcomes_linked CHECK ((outcome = 'linked') = (incident_id IS NOT NULL)),
  CONSTRAINT detection_outcomes_note_cap CHECK (char_length(note) <= 200)
);

CREATE INDEX detection_outcomes_incident_idx ON detection_outcomes (incident_id);
-- The queue query is "detections with no outcome, oldest first".
CREATE INDEX detections_created_id_idx ON detections (created_at, detection_id);
-- The correlator loads one pod's detections by time.
CREATE INDEX events_pod_uid_time_idx ON events (pod_uid, occurred_at) WHERE pod_uid IS NOT NULL;
