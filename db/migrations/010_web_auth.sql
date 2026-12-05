-- Phase 4: sign-in for the web app. Four tables and the role ks_web, which can touch
-- these tables and nothing else: the web app cannot read or change evidence or
-- incidents (it reads incidents only through the read API, with the key).
--
--   users           one row per person; email stored lower-case (unique); Argon2id hash
--   sessions        one row per signed-in browser; only the SHA-256 of the token is stored
--   login_attempts  every sign-in attempt, for the rate limits; rows older than 30 days
--                   are deleted by the web app
--   user_audit      who changed which user, and how. Insert-only for ks_web.

CREATE TABLE users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email                text NOT NULL UNIQUE
                       CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  password_hash        text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  role                 text NOT NULL CHECK (role IN ('viewer', 'analyst', 'admin')),
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  must_change_password boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  last_login_at        timestamptz
);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  user_agent   text CHECK (length(user_agent) <= 200),
  ip           text CHECK (length(ip) <= 64),
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE login_attempts (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email     text NOT NULL CHECK (length(email) <= 254),
  ip        text CHECK (length(ip) <= 64),
  succeeded boolean NOT NULL,
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_attempts_email_at_idx ON login_attempts (email, at);
CREATE INDEX login_attempts_at_idx ON login_attempts (at);

CREATE TABLE user_audit (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id  uuid REFERENCES users (id),          -- NULL: the users CLI (a person at the terminal)
  action    text NOT NULL CHECK (action IN ('create', 'role_change', 'disable', 'enable', 'logout_all', 'password_change')),
  target_id uuid NOT NULL REFERENCES users (id),
  detail    jsonb NOT NULL DEFAULT '{}'::jsonb,
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_audit_target_idx ON user_audit (target_id, at);

-- The role. Server-wide (like ks_correlator and ks_api); grants are per database.
-- `npm run db:migrate` sets its password and LOGIN from WEB_DATABASE_URL in .env.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ks_web') THEN
    CREATE ROLE ks_web NOLOGIN;
  END IF;
END
$$;

ALTER ROLE ks_web SET statement_timeout = '10s';

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ks_web;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ks_web;
GRANT USAGE ON SCHEMA public TO ks_web;

GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, login_attempts TO ks_web;
GRANT SELECT, INSERT, UPDATE ON users TO ks_web;
GRANT SELECT, INSERT ON user_audit TO ks_web;
