-- Enrichment columns on events: who the event belongs to, copied onto the row
-- when it is processed (pods are disposable; the investigation is not).
-- The existing columns and indexes do not change.

ALTER TABLE events
  -- Set by the ingest API from the API key used, never from the payload.
  ADD COLUMN origin             text        NOT NULL DEFAULT 'runtime',
  ADD COLUMN pod_uid            text,
  ADD COLUMN workload_kind      text,
  ADD COLUMN workload_name      text,
  ADD COLUMN service_account    text,
  ADD COLUMN node_name          text,
  ADD COLUMN pod_labels         jsonb,
  ADD COLUMN workload_privileged boolean,
  -- enriched | missing (container ID known, no workload row yet) | not_applicable.
  -- The default fills every existing (Phase 1) row with not_applicable, and keeps
  -- inserts that do not set it working. From step 5 the worker always sets it.
  ADD COLUMN enrichment_status  text        NOT NULL DEFAULT 'not_applicable',
  ADD COLUMN enriched_at        timestamptz,
  -- Null until the rule engine has run on the event. The backfill job uses it.
  ADD COLUMN detected_at        timestamptz,
  ADD CONSTRAINT events_origin CHECK (origin IN ('runtime', 'k8s-watch')),
  ADD CONSTRAINT events_enrichment_status CHECK (enrichment_status IN ('enriched', 'missing', 'not_applicable'));

CREATE INDEX events_workload_idx ON events (workload_name, occurred_at);
-- Partial indexes stay tiny: they only hold the rows the backfill job looks for.
CREATE INDEX events_enrichment_missing_idx ON events (received_at) WHERE enrichment_status = 'missing';
CREATE INDEX events_undetected_idx         ON events (received_at) WHERE detected_at IS NULL;
