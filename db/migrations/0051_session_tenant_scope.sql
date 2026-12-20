-- 0051_session_tenant_scope.sql
-- A session id is a credential, but it is not a GLOBAL credential: the row
-- behind it belongs to a tenant, and the tenant's boundary applies to it like
-- it applies to every other row.
--
-- `app_sessions_select` and `app_sessions_delete` (0022) used
-- `USING (session_id = app_current_session())` with NO tenant predicate, and
-- `app.session_id` is a GUC the caller sets for ITSELF. So a transaction with
-- NO tenant context at all could read another tenant's session row — its
-- tenant, its user and its roles — and delete it. A session row is only
-- visible, and only deletable, inside its own tenant's context.
--
-- WHAT STILL HAS TO WORK:
--
--   * THE SIGN-IN FLOW resolves a session BY ITS ID, and at that moment the
--     caller has no tenant context — the tenant is what the session row says.
--     The sanctioned path for that is `app_session_tenant(id)` below: it
--     answers ONE question (which tenant owns this session id) and returns
--     nothing else. The store then reads the row inside that tenant's
--     context, where the ordinary policy applies — so the row itself is
--     still only ever read from within its own tenant.
--   * CREATING a session sets the tenant AND the session id, so the INSERT
--     and the RETURNING both pass.
--   * LOGGING OUT deletes the session inside its own tenant's context.
--   * The tenant administrator revoking a user's sessions runs as the
--     platform role, which is not subject to these policies.
--
-- The policies are REPLACED, not edited: 0022 is applied and immutable.
--
-- Replacing a policy takes an ACCESS EXCLUSIVE lock on the table, so the
-- lock and the statement are both bounded: a migration must not queue behind
-- a long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

DROP POLICY IF EXISTS app_sessions_select ON app_sessions;
CREATE POLICY app_sessions_select ON app_sessions
  FOR SELECT USING (session_id = app_current_session() AND tenant_id = app_current_tenant());

DROP POLICY IF EXISTS app_sessions_update ON app_sessions;
CREATE POLICY app_sessions_update ON app_sessions
  FOR UPDATE USING (session_id = app_current_session() AND tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

DROP POLICY IF EXISTS app_sessions_delete ON app_sessions;
CREATE POLICY app_sessions_delete ON app_sessions
  FOR DELETE USING (session_id = app_current_session() AND tenant_id = app_current_tenant());

-- Which tenant owns this session id?
--
-- This is the credential exchange, and it is deliberately narrow: it returns
-- a tenant id and nothing else — no user, no roles, no expiry. A tenant id
-- is not a secret (it is in the verified token's claims), and the row itself
-- is still only readable from inside that tenant's context.
CREATE OR REPLACE FUNCTION app_session_tenant(p_session_id text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.tenant_id FROM app_sessions s WHERE s.session_id = p_session_id
$$;

GRANT EXECUTE ON FUNCTION app_session_tenant(text) TO hrms_app;
