-- Least-privilege database roles for the Phase 3 services.
--   ks_correlator: reads the evidence (events, detections); writes only the Phase 3
--                  result tables and the outcome queue. Used by the correlator and
--                  the rebuild tool.
--   ks_api:        SELECT only, and on events and detections only the columns the
--                  read API shows (never raw payloads, command lines or reasons).
-- If either service is ever compromised, it still cannot change evidence.
--
-- Roles belong to the whole Postgres server, so they are created once (the dev,
-- test and e2e databases share them); the grants below are per database. No
-- password is stored here: `npm run db:migrate` sets each role's password (and
-- LOGIN) from CORRELATOR_DATABASE_URL and API_DATABASE_URL in .env.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ks_correlator') THEN
    CREATE ROLE ks_correlator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ks_api') THEN
    CREATE ROLE ks_api NOLOGIN;
  END IF;
END
$$;

-- Every connection of either role gives up a statement after 10 seconds.
ALTER ROLE ks_correlator SET statement_timeout = '10s';
ALTER ROLE ks_api SET statement_timeout = '10s';

-- Start from nothing in this database, then grant exactly what is needed.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ks_correlator, ks_api;
GRANT USAGE ON SCHEMA public TO ks_correlator, ks_api;

GRANT SELECT ON events, detections TO ks_correlator;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON incidents, incident_detections, incident_processes, incident_risk_factors, detection_outcomes
  TO ks_correlator;

GRANT SELECT ON incidents, incident_detections, incident_processes, incident_risk_factors TO ks_api;
GRANT SELECT (event_id, occurred_at) ON events TO ks_api;
GRANT SELECT (detection_id, event_id, rule_id, stage, score_final, severity) ON detections TO ks_api;
