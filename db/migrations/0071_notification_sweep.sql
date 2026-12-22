-- 0071: the periodic reminder sweep needs a tenant list, and the worker runs
-- under row-level security.
--
-- The worker sends two kinds of reminders nobody triggers by hand:
--   * DECLARATION_WINDOW CLOSING: seven days before a declaration window is
--     due to close, tell the employees who have a portal account;
--   * DOCUMENT_PENDING: a required document is still not on file - tell the
--     employee, once a week, until it is.
--
-- Neither event arrives through an HTTP request, so no tenant context is set
-- when the sweep starts. Listing tenants directly would be zero rows under
-- RLS, and granting the worker a way around RLS would be a door nobody
-- needs. This function is the narrow door instead, the shape of
-- `claim_next_job` and `claim_pending_notifications`: it returns ONLY the
-- tenant ids that have work waiting for the sweep, and nothing about the
-- people in them.
--
-- SECURITY DEFINER, search_path pinned, executable by hrms_app only.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION notification_sweep_tenants(
  p_today date DEFAULT current_date
)
RETURNS TABLE(sweep_tenant_id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $function$
  SELECT DISTINCT t.tid
    FROM (
      -- A declaration window is open and has a planned closing date within
      -- the next seven days (the reminder is due).
      SELECT ts.tenant_id AS tid
        FROM tenant_settings ts
       WHERE ts.key LIKE 'tds.declarationWindow.%'
         AND ts.recorded_until IS NULL
         AND ts.valid_to IS NULL
         AND ts.valid_from <= current_date
         AND ts.value->>'status' = 'OPEN'
         AND ts.value->>'closesOn' ~ '^\d{4}-\d{2}-\d{2}$'
         AND (ts.value->>'closesOn')::date BETWEEN p_today AND (p_today + 7)
      UNION
      -- The tenant has at least one active required document: whether anyone
      -- is missing one is decided inside the tenant's own transaction.
      SELECT dr.tenant_id AS tid
        FROM document_requirements dr
       WHERE dr.active
         AND dr.required
    ) t
$function$;

REVOKE ALL ON FUNCTION notification_sweep_tenants(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_sweep_tenants(date) TO hrms_app;
