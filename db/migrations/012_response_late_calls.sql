-- A Kubernetes call can finish after its request has moved on: cancelled while it was being
-- planned, or finished by another responder that took over a stuck one. The call happened,
-- so it must still be recorded. 011 refused such a row.
--
-- Still true: the responder adds only k8s_call rows, and only for a request it is working
-- on, or one it had claimed that changed within the last two minutes (a call gives up
-- after seconds).
CREATE OR REPLACE FUNCTION response_audit_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ks_responder' THEN
    IF NEW.event <> 'k8s_call' OR NEW.actor_kind <> 'responder' OR NEW.actor_id IS NOT NULL
       OR NEW.from_status IS NOT NULL OR NEW.to_status IS NOT NULL THEN
      RAISE EXCEPTION 'the responder may add only k8s_call rows' USING ERRCODE = 'KS002';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM response_requests r
                    WHERE r.id = NEW.request_id
                      AND (r.status IN ('planning', 'executing')
                           OR (r.claimed_at IS NOT NULL AND r.updated_at > now() - interval '2 minutes'))) THEN
      RAISE EXCEPTION 'no cluster call belongs to a request that is not being worked on' USING ERRCODE = 'KS003';
    END IF;
    NEW.at := clock_timestamp();
  ELSIF current_user = 'ks_web' THEN
    RAISE EXCEPTION 'the web app writes no audit rows' USING ERRCODE = 'KS002';
  END IF;
  RETURN NEW;
END
$$;
