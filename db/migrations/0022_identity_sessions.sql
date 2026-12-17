-- 0022_identity_sessions.sql
-- Server-side session records and pending OAuth requests.
--
-- These are IDENTITY rows, not payroll rows, and their visibility rule is
-- deliberately different from a tenant's data:
--
--   * A session id IS the credential. The browser holds an opaque 256-bit id
--     in an HttpOnly cookie; the row behind it carries the tenant context.
--     The app role may read exactly the row whose id it presents, and no
--     other - a tenant context is never enough to read a session, and a
--     session id never lets a caller read anything else.
--   * The rows hold no payroll data: a tenant id, a user id and a role list.
--   * Storage is in Postgres rather than in process memory because the API
--     runs as more than one task behind the load balancer: an in-process
--     store makes every second request after a login fail with a 401, and it
--     loses every session on a deploy.
--
-- Deny by default: with no identity setting in the transaction, every
-- statement sees zero rows.

CREATE OR REPLACE FUNCTION app_current_session() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.session_id', true), '')
$$;

CREATE OR REPLACE FUNCTION app_current_oauth_state() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.oauth_state', true), '')
$$;

-- ---------------------------------------------------------------------------
-- app_sessions: one row per signed-in browser session
-- ---------------------------------------------------------------------------
CREATE TABLE app_sessions (
  session_id  text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL,
  roles       jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);

CREATE INDEX app_sessions_tenant_id_idx ON app_sessions (tenant_id, expires_at);
CREATE INDEX app_sessions_expires_at_idx ON app_sessions (expires_at);

ALTER TABLE app_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_sessions FORCE ROW LEVEL SECURITY;

-- Exactly one policy per command, so the permissive policies never OR
-- themselves into something weaker than intended.
CREATE POLICY app_sessions_select ON app_sessions
  FOR SELECT USING (session_id = app_current_session());
CREATE POLICY app_sessions_insert ON app_sessions
  FOR INSERT WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY app_sessions_update ON app_sessions
  FOR UPDATE USING (session_id = app_current_session())
  WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY app_sessions_delete ON app_sessions
  FOR DELETE USING (session_id = app_current_session());

-- ---------------------------------------------------------------------------
-- oauth_auth_requests: a pending authorisation request, single use
-- ---------------------------------------------------------------------------
CREATE TABLE oauth_auth_requests (
  state         text PRIMARY KEY,
  code_verifier text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);

CREATE INDEX oauth_auth_requests_expires_at_idx ON oauth_auth_requests (expires_at);

ALTER TABLE oauth_auth_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_auth_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY oauth_auth_requests_insert ON oauth_auth_requests
  FOR INSERT WITH CHECK (state = app_current_oauth_state());
CREATE POLICY oauth_auth_requests_select ON oauth_auth_requests
  FOR SELECT USING (state = app_current_oauth_state());
CREATE POLICY oauth_auth_requests_delete ON oauth_auth_requests
  FOR DELETE USING (state = app_current_oauth_state());

-- The app role may manage these tables but must not rewrite the identity
-- plumbing itself.
GRANT SELECT, INSERT, UPDATE, DELETE ON app_sessions TO hrms_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON oauth_auth_requests TO hrms_app;
