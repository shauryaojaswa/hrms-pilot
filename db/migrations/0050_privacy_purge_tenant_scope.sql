-- 0050_privacy_purge_tenant_scope.sql
-- The sanctioned biometric purge may only purge the CALLER's own tenant.
--
-- `privacy_purge_employee_biometric(p_tenant, p_employee)` (0032) is SECURITY
-- DEFINER, so row-level security does not apply inside it, and it took the
-- tenant id FROM THE CALLER: a caller in tenant A could name tenant B's
-- employee and the function deleted tenant B's punch rows. A tenant's
-- biometric data is that tenant's data — the erasure of one tenant's punches
-- is not the caller's to perform.
--
-- The function keeps its signature (its callers do not change) and now:
--   * refuses a purge for a tenant other than the one in context, and
--   * pins its search_path, so nothing in the caller's session can decide
--     which `attendance_punches` the function touches.
--
-- THE REFUSAL IS LOUD AND FINAL. A cross-tenant purge deletes nothing and
-- RAISES AN ERROR: the caller cannot ignore it and cannot proceed as though
-- the erasure happened. An erasure request against another tenant is not a
-- mistake to be logged past - it is an attempt to destroy a different
-- customer's biometric data, and the only safe answer is to stop the caller
-- in its tracks. A call with NO tenant context at all is a broken caller for
-- the same reason. In both cases a compliance workflow can never record a
-- purge that did not happen as if it had.
--
-- The lock and the statement are both bounded: a migration must not queue
-- behind a long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

CREATE OR REPLACE FUNCTION privacy_purge_employee_biometric(p_tenant uuid, p_employee uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  n integer := 0;
  ctx_tenant uuid := app_current_tenant();
BEGIN
  IF ctx_tenant IS NULL THEN
    RAISE EXCEPTION
      'privacy purge refused: no tenant in context (asked for tenant %)', p_tenant;
  END IF;
  IF p_tenant IS DISTINCT FROM ctx_tenant THEN
    RAISE EXCEPTION
      'privacy purge refused: tenant % may not purge the biometric data of tenant %',
      ctx_tenant, p_tenant;
  END IF;

  ALTER TABLE attendance_punches DISABLE TRIGGER attendance_punches_append_only;
  DELETE FROM attendance_punches WHERE tenant_id = p_tenant AND employee_id = p_employee;
  GET DIAGNOSTICS n = ROW_COUNT;
  ALTER TABLE attendance_punches ENABLE TRIGGER attendance_punches_append_only;
  RETURN n;
END;
$$;

GRANT EXECUTE ON FUNCTION privacy_purge_employee_biometric(uuid, uuid) TO hrms_app;
