-- 0068: a payroll run must never sit in COMPUTING for ever.
--
-- 0048's header tells the first half of the story: while the status
-- constraint lacked FAILED, the worker's attempt to record a failure was
-- REFUSED and the run stayed in COMPUTING with the reason hidden on its job
-- row. 0048 restored the state. What it left behind is the second half: the
-- run that was orphaned before the fix (and any future divergence - a job
-- that reaches FAILED while the marking write itself fails) has nothing that
-- ever comes back for it. The screen showed "Computing" with zero amounts
-- while `jobs.last_error` held the real reason: "Record attendance for the
-- period before running payroll."
--
-- This function is that reconciliation. It is deliberately narrow:
--   * it only moves a run OUT of COMPUTING, and only into FAILED;
--   * it only touches a run whose compute job is TERMINAL (status FAILED) or
--     gone entirely - a job still PENDING or RUNNING means the worker is
--     coming, and the normal path owns those;
--   * it only looks at runs older than p_min_age, so it can never race the
--     worker's own mark-on-exhaustion path;
--   * the reason it records is the reason the job carried, not a guess.
--
-- SECURITY DEFINER and cross-tenant on purpose: the orphan's tenant is known
-- only from the job row, exactly like `claim_next_job`, which is the one
-- other cross-tenant door. Owned by the migration runner (BYPASSRLS on RDS),
-- search_path pinned, and only the worker may execute it.

-- The runner wraps each migration in its own transaction, so these bounds
-- apply to this file and to nothing else: a statement that cannot get its
-- lock waits five seconds and says so, instead of queueing behind a long
-- transaction and holding every later migration up with it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION reconcile_abandoned_payroll_runs(
  p_min_age interval DEFAULT '10 minutes'
)
RETURNS TABLE(reconciled_run_id uuid, reconciled_tenant_id uuid, reconciled_reason text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN QUERY
  WITH doomed AS (
    SELECT r2.id           AS rid,
           r2.tenant_id    AS tid,
           COALESCE(
             j.last_error,
             'the compute job disappeared before the run could finish'
           )               AS reason
      FROM payroll_runs r2
      LEFT JOIN jobs j
        ON j.queue = 'payroll.run'
       AND j.payload->>'runId' = r2.id::text
     WHERE r2.status = 'COMPUTING'
       AND r2.created_at < now() - p_min_age
       AND (j.id IS NULL OR j.status = 'FAILED')
  ),
  marked AS (
    UPDATE payroll_runs r
       SET status = 'FAILED',
           failed_at = now(),
           failure_reason = d.reason
      FROM doomed d
     WHERE r.id = d.rid
       AND r.tenant_id = d.tid
       AND r.status = 'COMPUTING'
     RETURNING r.id, r.tenant_id, r.failure_reason
  ),
  stepped AS (
    UPDATE payroll_run_steps s
       SET status = 'FAILED',
           error = m.failure_reason,
           finished_at = now()
      FROM marked m
     WHERE s.tenant_id = m.tenant_id
       AND s.run_id = m.id
       AND s.status IN ('PENDING', 'RUNNING')
     RETURNING s.run_id
  )
  SELECT m.id, m.tenant_id, m.failure_reason FROM marked m;
END;
$function$;

-- The worker runs as the app role and is the only caller.
REVOKE ALL ON FUNCTION reconcile_abandoned_payroll_runs(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reconcile_abandoned_payroll_runs(interval) TO hrms_app;
