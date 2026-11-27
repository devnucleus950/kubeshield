-- The watcher's memory of which configuration violations it already reported,
-- so a restart does not report every risky pod again.
-- No foreign key to events: the event may still be in the queue when this is written.

CREATE TABLE emitted_violations (
  dedupe_key  text        PRIMARY KEY,               -- pod_uid|check_id|container_name
  emitted_at  timestamptz NOT NULL DEFAULT now(),
  event_id    uuid        NOT NULL                   -- the ID the ingest API returned
);
