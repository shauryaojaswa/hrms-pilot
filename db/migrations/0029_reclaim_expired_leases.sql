-- 0029_reclaim_expired_leases.sql
-- A job whose worker died must be picked up again.
--
-- The drill in `tests/load/worker-drill.mjs` kills the worker in the middle of
-- a month. The worker had LEASED the job and died with it: the lease expired,
-- but `claim_next_job` only ever leased a job whose status was PENDING, so
-- nothing reclaimed it. The month stayed at COMPUTING for ever and no amount
-- of waiting would have finished it - the payroll of 200 employees silently
-- stopped, with no error anywhere.
--
-- The claim now also takes a job whose lease has expired. The attempts
-- counter still guards the loop: after `max_attempts` the job is FAILED and
-- the run is marked FAILED with the reason.

CREATE OR REPLACE FUNCTION public.claim_next_job(p_queue text, p_worker_id text, p_lease_seconds integer DEFAULT 300, p_max_attempts integer DEFAULT 5)
 RETURNS TABLE(job_id bigint, job_tenant_id uuid, job_payload jsonb, job_attempts integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_id bigint;
  v_tenant uuid;
  v_payload jsonb;
  v_attempts int;
BEGIN
  SELECT j.id, j.tenant_id, j.payload, j.attempts
    INTO v_id, v_tenant, v_payload, v_attempts
    FROM jobs j
   WHERE j.queue = p_queue
     AND j.run_at <= now()
     -- A PENDING job, or one whose worker died with the lease still on it.
     AND (
       j.status = 'PENDING'
       OR (j.status = 'LEASED' AND j.lease_until IS NOT NULL AND j.lease_until < now())
     )
   ORDER BY j.run_at, j.id
     FOR UPDATE SKIP LOCKED
   LIMIT 1;
  IF v_id IS NULL THEN
    RETURN;
  END IF;

  IF v_attempts >= p_max_attempts THEN
    UPDATE jobs
       SET status = 'FAILED', failed_reason = 'max attempts exceeded', updated_at = now()
     WHERE id = v_id;
    RETURN;
  END IF;

  UPDATE jobs
     SET status = 'LEASED',
         worker_id = p_worker_id,
         lease_until = now() + make_interval(secs => p_lease_seconds),
         heartbeat_at = now(),
         attempts = attempts + 1,
         updated_at = now()
   WHERE id = v_id;

  job_id := v_id;
  job_tenant_id := v_tenant;
  job_payload := v_payload;
  job_attempts := v_attempts + 1;
  RETURN NEXT;
END $function$;
