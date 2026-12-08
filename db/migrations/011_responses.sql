-- Phase 5: response requests, their audit trail and the responder's heartbeat.
--
-- Postgres is the single source of truth for every request, and the LAST line of defence:
--   * a request's status moves only along a fixed table, each move by one database role;
--   * the person who asked can never approve (constraint AND trigger);
--   * every status change writes its audit row in the same transaction, by the database
--     itself: neither app role can write, change or delete a status row;
--   * the responder may add only "k8s_call" rows to the audit.
--
-- Who is acting: every transaction that inserts or changes a request first runs
--   SET LOCAL kubeshield.actor_id = '<user uuid>'      (the web app)
--   SET LOCAL kubeshield.actor_id = 'responder'        (the responder)
-- Without it the change is refused. NOTE: the web app names the actor itself, so these
-- rules stop bugs, not somebody who has taken over the web server.
--
-- Error codes raised here, so callers can answer properly:
--   KS001  this move is not allowed from the current status
--   KS002  this actor (or database role) may not make this change
--   KS003  the move is allowed, but a condition for it is not met

CREATE TABLE response_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('alert', 'isolate', 'undo')),
  undo_of          uuid REFERENCES response_requests (id),
  -- No foreign key: correlate:rebuild may replace incidents, and the record of what was
  -- done must survive that.
  incident_id      uuid NOT NULL,
  target_namespace text NOT NULL
                   CHECK (length(target_namespace) <= 63 AND target_namespace ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$'),
  target_pod       text NOT NULL
                   CHECK (length(target_pod) <= 253 AND target_pod ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$'),
  target_uid       text CHECK (length(target_uid) <= 64),
  reason           text NOT NULL CHECK (char_length(btrim(reason)) >= 10 AND char_length(reason) <= 500),
  status           text NOT NULL CHECK (status IN ('planning', 'awaiting_approval', 'approved', 'executing',
                                                  'invalid', 'rejected', 'cancelled', 'expired', 'done', 'failed', 'simulated')),
  requested_by     uuid NOT NULL REFERENCES users (id),
  requested_at     timestamptz NOT NULL DEFAULT now(),
  plan             jsonb,
  dry_run          jsonb,
  plan_error       jsonb,
  planned_at       timestamptz,
  decided_by       uuid REFERENCES users (id),
  decided_at       timestamptz,
  decision_note    text CHECK (char_length(decision_note) <= 500),
  claimed_at       timestamptz,
  finished_at      timestamptz,
  result           jsonb,
  inverse          jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT response_requests_four_eyes CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT response_requests_undo_of CHECK ((kind = 'undo') = (undo_of IS NOT NULL))
);

-- At most one open isolate per pod.
CREATE UNIQUE INDEX response_requests_one_open_isolate ON response_requests (target_namespace, target_pod)
  WHERE kind = 'isolate' AND status IN ('planning', 'awaiting_approval', 'approved', 'executing');
-- At most one live (or successful) undo per isolation.
CREATE UNIQUE INDEX response_requests_one_live_undo ON response_requests (undo_of)
  WHERE status NOT IN ('invalid', 'rejected', 'cancelled', 'expired', 'failed', 'simulated');
CREATE INDEX response_requests_status_idx ON response_requests (status, requested_at);
CREATE INDEX response_requests_incident_idx ON response_requests (incident_id, requested_at);
CREATE INDEX response_requests_recent_idx ON response_requests (requested_at DESC, id DESC);

CREATE TABLE response_audit (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  uuid NOT NULL REFERENCES response_requests (id),
  at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_kind  text NOT NULL CHECK (actor_kind IN ('user', 'responder')),
  actor_id    uuid REFERENCES users (id),
  event       text NOT NULL CHECK (event IN ('requested', 'planned', 'invalid', 'cancelled', 'approved', 'rejected',
                                             'expired', 'executing', 'done', 'failed', 'simulated', 'k8s_call')),
  from_status text,
  to_status   text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (octet_length(detail::text) <= 8192),
  CONSTRAINT response_audit_actor CHECK ((actor_kind = 'user') = (actor_id IS NOT NULL))
);
CREATE INDEX response_audit_request_idx ON response_audit (request_id, id);
CREATE INDEX response_audit_event_idx ON response_audit (event, id);

-- One row, rewritten by the responder on every poll. The web app only reads it.
CREATE TABLE responder_heartbeat (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  last_seen_at    timestamptz NOT NULL,
  execute_enabled boolean NOT NULL,
  version         text NOT NULL CHECK (length(version) <= 40)
);

-- ---------------------------------------------------------------------------------------
-- The state machine. Runs with the CALLER's rights, so current_user is the app role.
CREATE FUNCTION response_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  actor      text := nullif(current_setting('kubeshield.actor_id', true), '');
  actor_uuid uuid;
  actor_role text;
  actor_ok   boolean;
  original   response_requests%ROWTYPE;
  limit_text text;
BEGIN
  IF actor IS NULL THEN
    RAISE EXCEPTION 'kubeshield.actor_id is not set' USING ERRCODE = 'KS002';
  END IF;
  IF current_user = 'ks_web' THEN
    BEGIN
      actor_uuid := actor::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'the web app must name a user as the actor' USING ERRCODE = 'KS002';
    END;
    SELECT u.role, u.status = 'active' INTO actor_role, actor_ok FROM users u WHERE u.id = actor_uuid;
    IF actor_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'the actor is not an active user' USING ERRCODE = 'KS002';
    END IF;
  ELSIF current_user = 'ks_responder' THEN
    IF actor <> 'responder' THEN
      RAISE EXCEPTION 'the responder cannot act as a user' USING ERRCODE = 'KS002';
    END IF;
  ELSE
    RAISE EXCEPTION 'role % may not insert or change response requests', current_user USING ERRCODE = 'KS002';
  END IF;

  -- ---- new request ----
  IF TG_OP = 'INSERT' THEN
    IF current_user <> 'ks_web' THEN
      RAISE EXCEPTION 'only the web app creates requests' USING ERRCODE = 'KS002';
    END IF;
    IF NEW.status <> 'planning' THEN
      RAISE EXCEPTION 'a new request starts in planning' USING ERRCODE = 'KS001';
    END IF;
    IF actor_role NOT IN ('analyst', 'admin') OR NEW.requested_by <> actor_uuid THEN
      RAISE EXCEPTION 'only an analyst or admin may request, for themselves' USING ERRCODE = 'KS002';
    END IF;
    IF NEW.plan IS NOT NULL OR NEW.dry_run IS NOT NULL OR NEW.plan_error IS NOT NULL OR NEW.planned_at IS NOT NULL
       OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decision_note IS NOT NULL
       OR NEW.claimed_at IS NOT NULL OR NEW.finished_at IS NOT NULL OR NEW.result IS NOT NULL OR NEW.inverse IS NOT NULL THEN
      RAISE EXCEPTION 'a new request carries no plan, decision or result' USING ERRCODE = 'KS003';
    END IF;
    IF NEW.kind = 'undo' THEN
      SELECT * INTO original FROM response_requests r WHERE r.id = NEW.undo_of;
      IF NOT FOUND OR original.kind <> 'isolate' OR original.status <> 'done' THEN
        RAISE EXCEPTION 'only a finished isolation can be undone' USING ERRCODE = 'KS001';
      END IF;
      IF NEW.target_namespace <> original.target_namespace OR NEW.target_pod <> original.target_pod
         OR NEW.target_uid IS DISTINCT FROM original.target_uid OR NEW.incident_id <> original.incident_id THEN
        RAISE EXCEPTION 'an undo has the same target and incident as its isolation' USING ERRCODE = 'KS003';
      END IF;
    END IF;
    NEW.requested_at := now();   -- the database's clock, never the caller's
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  -- ---- change ----
  IF NEW.id <> OLD.id OR NEW.kind <> OLD.kind OR NEW.undo_of IS DISTINCT FROM OLD.undo_of
     OR NEW.incident_id <> OLD.incident_id OR NEW.target_namespace <> OLD.target_namespace
     OR NEW.target_pod <> OLD.target_pod OR NEW.reason <> OLD.reason
     OR NEW.requested_by <> OLD.requested_by OR NEW.requested_at <> OLD.requested_at THEN
    RAISE EXCEPTION 'what was requested cannot be changed' USING ERRCODE = 'KS003';
  END IF;
  IF OLD.target_uid IS NOT NULL AND NEW.target_uid IS DISTINCT FROM OLD.target_uid THEN
    RAISE EXCEPTION 'the target pod UID cannot be changed' USING ERRCODE = 'KS003';
  END IF;
  NEW.updated_at := now();

  -- No status change: only the responder renewing its claim while it works.
  IF NEW.status = OLD.status THEN
    IF current_user = 'ks_responder' AND OLD.status IN ('planning', 'executing')
       AND (to_jsonb(NEW) - 'claimed_at' - 'updated_at') = (to_jsonb(OLD) - 'claimed_at' - 'updated_at') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'a request in % cannot be edited', OLD.status USING ERRCODE = 'KS001';
  END IF;

  -- The table of allowed moves. Anything else is refused, whoever tries it.
  IF NOT (
       (current_user = 'ks_web' AND OLD.status IN ('planning', 'awaiting_approval') AND NEW.status = 'cancelled')
    OR (current_user = 'ks_web' AND OLD.status = 'awaiting_approval' AND NEW.status IN ('approved', 'rejected'))
    OR (current_user = 'ks_responder' AND OLD.status = 'planning' AND NEW.status IN ('awaiting_approval', 'invalid', 'expired'))
    OR (current_user = 'ks_responder' AND OLD.status = 'awaiting_approval' AND NEW.status = 'expired')
    OR (current_user = 'ks_responder' AND OLD.status = 'approved' AND NEW.status IN ('expired', 'executing'))
    OR (current_user = 'ks_responder' AND OLD.status = 'executing' AND NEW.status IN ('done', 'failed', 'simulated'))
  ) THEN
    RAISE EXCEPTION 'move from % to % is not allowed for %', OLD.status, NEW.status, current_user USING ERRCODE = 'KS001';
  END IF;

  -- The plan is fixed once planning ends: what a person approved cannot change afterwards.
  IF OLD.status <> 'planning' AND (NEW.plan IS DISTINCT FROM OLD.plan OR NEW.dry_run IS DISTINCT FROM OLD.dry_run
       OR NEW.plan_error IS DISTINCT FROM OLD.plan_error OR NEW.planned_at IS DISTINCT FROM OLD.planned_at
       OR NEW.target_uid IS DISTINCT FROM OLD.target_uid) THEN
    RAISE EXCEPTION 'the plan cannot change after planning' USING ERRCODE = 'KS003';
  END IF;
  IF NEW.status NOT IN ('approved', 'rejected') AND (NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decision_note IS DISTINCT FROM OLD.decision_note) THEN
    RAISE EXCEPTION 'only an approval or rejection records a decision' USING ERRCODE = 'KS003';
  END IF;
  IF NEW.status NOT IN ('done', 'failed', 'simulated') AND (NEW.finished_at IS DISTINCT FROM OLD.finished_at
       OR NEW.result IS DISTINCT FROM OLD.result OR NEW.inverse IS DISTINCT FROM OLD.inverse) THEN
    RAISE EXCEPTION 'only finishing records a result' USING ERRCODE = 'KS003';
  END IF;

  CASE NEW.status
    WHEN 'awaiting_approval' THEN
      IF NEW.plan IS NULL OR NEW.dry_run IS NULL OR (NEW.dry_run -> 'passed') IS DISTINCT FROM 'true'::jsonb
         OR NEW.plan_error IS NOT NULL THEN
        RAISE EXCEPTION 'awaiting approval needs a plan and a passed dry run' USING ERRCODE = 'KS003';
      END IF;
      NEW.planned_at := now();
    WHEN 'invalid' THEN
      IF NEW.plan_error IS NULL THEN
        RAISE EXCEPTION 'invalid needs plan_error' USING ERRCODE = 'KS003';
      END IF;
      NEW.planned_at := now();
    WHEN 'cancelled' THEN
      IF actor_uuid <> OLD.requested_by THEN
        RAISE EXCEPTION 'only the requester may cancel' USING ERRCODE = 'KS002';
      END IF;
    WHEN 'approved', 'rejected' THEN
      IF actor_role <> 'admin' OR actor_uuid = OLD.requested_by THEN
        RAISE EXCEPTION 'only an admin who did not ask for it may decide' USING ERRCODE = 'KS002';
      END IF;
      IF NEW.decided_by IS DISTINCT FROM actor_uuid THEN
        RAISE EXCEPTION 'decided_by must be the actor' USING ERRCODE = 'KS002';
      END IF;
      IF NEW.status = 'rejected' AND coalesce(btrim(NEW.decision_note), '') = '' THEN
        RAISE EXCEPTION 'a rejection needs a note' USING ERRCODE = 'KS003';
      END IF;
      NEW.decided_at := now();
    WHEN 'expired' THEN
      -- The limits live in the responder's settings; it passes them in this transaction.
      IF OLD.status = 'approved' THEN
        limit_text := nullif(current_setting('kubeshield.approved_max_age_seconds', true), '');
        IF limit_text IS NULL OR NOT OLD.decided_at < now() - make_interval(secs => limit_text::double precision) THEN
          RAISE EXCEPTION 'this approval is not old enough to expire' USING ERRCODE = 'KS003';
        END IF;
      ELSE
        limit_text := nullif(current_setting('kubeshield.request_ttl_seconds', true), '');
        IF limit_text IS NULL OR NOT OLD.requested_at < now() - make_interval(secs => limit_text::double precision) THEN
          RAISE EXCEPTION 'this request is not old enough to expire' USING ERRCODE = 'KS003';
        END IF;
      END IF;
      NEW.finished_at := OLD.finished_at;
    WHEN 'executing' THEN
      IF NEW.claimed_at IS NULL THEN
        RAISE EXCEPTION 'executing needs claimed_at' USING ERRCODE = 'KS003';
      END IF;
      -- Stricter than needed by the table: a stale approval can never start, even by a bug.
      limit_text := nullif(current_setting('kubeshield.approved_max_age_seconds', true), '');
      IF limit_text IS NULL OR OLD.decided_at < now() - make_interval(secs => limit_text::double precision) THEN
        RAISE EXCEPTION 'this approval is too old to start' USING ERRCODE = 'KS003';
      END IF;
    WHEN 'done', 'failed', 'simulated' THEN
      IF NEW.finished_at IS NULL OR NEW.result IS NULL THEN
        RAISE EXCEPTION 'finishing needs finished_at and result' USING ERRCODE = 'KS003';
      END IF;
      NEW.finished_at := now();
  END CASE;
  RETURN NEW;
END
$$;

CREATE TRIGGER response_requests_guard BEFORE INSERT OR UPDATE ON response_requests
  FOR EACH ROW EXECUTE FUNCTION response_requests_guard();

-- ---------------------------------------------------------------------------------------
-- The audit row of every status change. SECURITY DEFINER: it writes with the owner's
-- rights, so ks_web needs (and has) no INSERT on the audit table at all.
CREATE FUNCTION response_requests_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  actor   text := current_setting('kubeshield.actor_id', true);
  who     text := CASE WHEN actor = 'responder' THEN 'responder' ELSE 'user' END;
  who_id  uuid := CASE WHEN actor = 'responder' THEN NULL ELSE actor::uuid END;
  what    text;
  details jsonb := '{}'::jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    what := 'requested';
    details := jsonb_build_object('kind', NEW.kind, 'namespace', NEW.target_namespace, 'pod', NEW.target_pod,
                                  'incident_id', NEW.incident_id, 'undo_of', NEW.undo_of);
  ELSIF NEW.status = OLD.status THEN
    RETURN NULL;   -- a renewed claim is not a status change
  ELSE
    what := CASE NEW.status WHEN 'awaiting_approval' THEN 'planned' ELSE NEW.status END;
    IF NEW.status = 'invalid' THEN
      details := jsonb_build_object('code', NEW.plan_error ->> 'code', 'message', left(NEW.plan_error ->> 'message', 500));
    ELSIF NEW.status IN ('approved', 'rejected') AND NEW.decision_note IS NOT NULL THEN
      details := jsonb_build_object('note', NEW.decision_note);
    ELSIF NEW.status IN ('done', 'failed', 'simulated') THEN
      details := jsonb_strip_nulls(jsonb_build_object('code', NEW.result ->> 'code', 'message', left(NEW.result ->> 'message', 500)));
    END IF;
  END IF;
  INSERT INTO response_audit (request_id, actor_kind, actor_id, event, from_status, to_status, detail)
  VALUES (NEW.id, who, who_id, what, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, details);
  RETURN NULL;
END
$$;

CREATE TRIGGER response_requests_audit AFTER INSERT OR UPDATE ON response_requests
  FOR EACH ROW EXECUTE FUNCTION response_requests_audit();

-- ---------------------------------------------------------------------------------------
-- Direct inserts into the audit: the responder may record only the Kubernetes calls it
-- made, while it is planning or executing that request.
CREATE FUNCTION response_audit_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ks_responder' THEN
    IF NEW.event <> 'k8s_call' OR NEW.actor_kind <> 'responder' OR NEW.actor_id IS NOT NULL
       OR NEW.from_status IS NOT NULL OR NEW.to_status IS NOT NULL THEN
      RAISE EXCEPTION 'the responder may add only k8s_call rows' USING ERRCODE = 'KS002';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM response_requests r WHERE r.id = NEW.request_id AND r.status IN ('planning', 'executing')) THEN
      RAISE EXCEPTION 'no cluster call belongs to a request that is not being planned or executed' USING ERRCODE = 'KS003';
    END IF;
    NEW.at := clock_timestamp();
  ELSIF current_user = 'ks_web' THEN
    RAISE EXCEPTION 'the web app writes no audit rows' USING ERRCODE = 'KS002';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER response_audit_guard BEFORE INSERT ON response_audit
  FOR EACH ROW EXECUTE FUNCTION response_audit_guard();

-- ---------------------------------------------------------------------------------------
-- Roles and grants. ks_responder is server-wide like the others; grants are per database.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ks_responder') THEN
    CREATE ROLE ks_responder NOLOGIN;
  END IF;
END
$$;
ALTER ROLE ks_responder SET statement_timeout = '10s';

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ks_responder;
GRANT USAGE ON SCHEMA public TO ks_responder;

GRANT SELECT ON response_requests, response_audit, responder_heartbeat TO ks_web;
GRANT INSERT (kind, undo_of, incident_id, target_namespace, target_pod, target_uid, reason, status, requested_by)
  ON response_requests TO ks_web;
GRANT UPDATE (status, decided_by, decided_at, decision_note) ON response_requests TO ks_web;

GRANT SELECT ON response_requests, response_audit TO ks_responder;
GRANT UPDATE (status, target_uid, plan, dry_run, plan_error, planned_at, claimed_at, finished_at, result, inverse)
  ON response_requests TO ks_responder;
GRANT INSERT (request_id, actor_kind, event, detail) ON response_audit TO ks_responder;
GRANT SELECT, INSERT, UPDATE ON responder_heartbeat TO ks_responder;
GRANT SELECT (id, role, status) ON users TO ks_responder;
