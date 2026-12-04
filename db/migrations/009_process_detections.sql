-- Which linked detections each process tree node fired, so a tree can be drawn with
-- the rule ids after each process ("bash pid 214 -> KS-RT-001 (execution)").
-- Derived from the detections like every other Phase 3 column: the correlator
-- writes it with the tree. Trees stored before this migration have an empty list
-- until their incident changes or `npm run correlate:rebuild -- --apply` is run.
ALTER TABLE incident_processes ADD COLUMN detection_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE incident_processes ADD CONSTRAINT incident_processes_detection_ids_cap
  CHECK (cardinality(detection_ids) <= 5000);
