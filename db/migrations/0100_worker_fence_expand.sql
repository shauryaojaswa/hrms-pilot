-- 0100_worker_fence_expand.sql
-- F-06 / F-07 expand-only migration: lease fencing tokens and a clean-deferral
-- counter for the payroll worker job queue.
--
-- The legacy claim_next_job / renew_job_lease / finish_job functions are kept
-- untouched so tasks already running the old worker code continue to work
-- during a rolling deploy. New worker code uses the _v2 functions, which:
--   * increment jobs.fence_token on every lease ownership change (claim or
--     reclaim of an expired lease), so a zombie worker from an older lease
--     epoch can never renew, finish, requeue or defer the job again;
--   * verify the fence token AND the owning worker AND a live lease on renew;
--   * keep `attempts` as the failure/execution budget (clean chunk deferrals
--     only increment `defer_count`, never reset `attempts`).
--
-- The new columns use constant defaults, which PostgreSQL 17 stores in the
-- catalog (metadata-only, no table rewrite).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS fence_token bigint NOT NULL DEFAULT 1;
-- bigint rather than integer: squawk's prefer-bigint-over-int rule rejects new
-- 32-bit integer columns (the value is a small counter, so no behaviour change).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS defer_count bigint NOT NULL DEFAULT 0;

COMMENT ON COLUMN jobs.fence_token IS
  'Lease ownership epoch (F-06). Incremented on every claim/reclaim; stale workers fail fenced updates.';
COMMENT ON COLUMN jobs.defer_count IS
  'Count of clean chunk deferrals (F-06/F-07). Separate from attempts so deferrals never consume the failure budget.';

-- Claim the next due job, or reclaim a LEASED job whose lease has expired.
-- Returns the new fence token so the worker can fence every later write.
CREATE OR REPLACE FUNCTION claim_next_job_v2(
  p_queue text,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 300,
  p_max_attempts integer DEFAULT 5
)
RETURNS TABLE (
  job_id bigint,
  job_tenant_id uuid,
  job_payload jsonb,
  job_attempts integer,
  job_fence_token bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id bigint;
  v_tenant uuid;
  v_payload jsonb;
  v_attempts int;
  v_status text;
  v_next_attempts int;
  v_fence bigint;
BEGIN
  SELECT j.id, j.tenant_id, j.payload, j.attempts, j.status
    INTO v_id, v_tenant, v_payload, v_attempts, v_status
    FROM public.jobs j
   WHERE j.queue = p_queue
     AND j.run_at <= now()
     AND (
       j.status = 'PENDING'
       OR (j.status = 'LEASED' AND j.lease_until IS NOT NULL AND j.lease_until < clock_timestamp())
     )
   ORDER BY j.run_at, j.id
     FOR UPDATE SKIP LOCKED
   LIMIT 1;

  IF v_id IS NULL THEN
    RETURN;
  END IF;

  -- attempts is the number of the execution attempt:
  --   * a brand-new PENDING job (attempts = 0) starts attempt 1;
  --   * a PENDING job returned by a clean chunk deferral keeps its attempt
  --     number (deferJob increments only defer_count);
  --   * a PENDING job returned by a failure requeue already carries the NEXT
  --     attempt number (requeue increments attempts atomically), so an
  --     attempt number equal to max_attempts is still a valid final attempt;
  --   * an expired LEASED job is a failed attempt whose worker died, so the
  --     reclaim consumes one attempt and starts the next.
  IF v_status = 'LEASED' THEN
    IF v_attempts >= p_max_attempts THEN
      UPDATE public.jobs
         SET status = 'FAILED',
             worker_id = NULL,
             lease_until = NULL,
             failed_reason = 'max attempts exceeded',
             updated_at = now()
       WHERE id = v_id;
      RETURN;
    END IF;
    v_next_attempts := v_attempts + 1;
  ELSE
    IF v_attempts > p_max_attempts THEN
      UPDATE public.jobs
         SET status = 'FAILED',
             worker_id = NULL,
             lease_until = NULL,
             failed_reason = 'max attempts exceeded',
             updated_at = now()
       WHERE id = v_id;
      RETURN;
    END IF;
    v_next_attempts := CASE WHEN v_attempts = 0 THEN 1 ELSE v_attempts END;
  END IF;

  UPDATE public.jobs
     SET status = 'LEASED',
         worker_id = p_worker_id,
         lease_until = now() + make_interval(secs => p_lease_seconds),
         heartbeat_at = now(),
         attempts = v_next_attempts,
         fence_token = fence_token + 1,
         updated_at = now()
   WHERE id = v_id
  RETURNING fence_token INTO v_fence;

  job_id := v_id;
  job_tenant_id := v_tenant;
  job_payload := v_payload;
  job_attempts := v_next_attempts;
  job_fence_token := v_fence;
  RETURN NEXT;
END;
$$;

-- Renew a live lease only for the current owner + fence token. A stale worker
-- (old fence) or an expired lease returns false so the worker stops working.
CREATE OR REPLACE FUNCTION renew_job_lease_v2(
  p_job_id bigint,
  p_worker_id text,
  p_fence_token bigint,
  p_lease_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ok boolean;
BEGIN
  UPDATE public.jobs
     SET lease_until = now() + make_interval(secs => p_lease_seconds),
         heartbeat_at = now(),
         updated_at = now()
   WHERE id = p_job_id
     AND worker_id = p_worker_id
     AND fence_token = p_fence_token
     AND status = 'LEASED'
     AND lease_until > clock_timestamp()
   RETURNING true INTO v_ok;
  RETURN coalesce(v_ok, false);
END;
$$;

-- Complete a job only if this worker still owns the current fence token.
-- Once another worker has reclaimed the job (fence bumped) this returns false
-- and the stale attempt cannot overwrite the new owner's state.
CREATE OR REPLACE FUNCTION finish_job_v2(
  p_job_id bigint,
  p_worker_id text,
  p_fence_token bigint,
  p_status text,
  p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ok boolean;
BEGIN
  IF p_status NOT IN ('DONE', 'FAILED') THEN
    RAISE EXCEPTION 'finish_job_v2: status must be DONE or FAILED';
  END IF;
  UPDATE public.jobs
     SET status = p_status,
         lease_until = NULL,
         last_error = p_error,
         failed_reason = CASE WHEN p_status = 'FAILED' THEN coalesce(p_error, 'failed') ELSE NULL END,
         updated_at = now()
   WHERE id = p_job_id
     AND worker_id = p_worker_id
     AND fence_token = p_fence_token
     AND status = 'LEASED'
   RETURNING true INTO v_ok;
  RETURN coalesce(v_ok, false);
END;
$$;

REVOKE ALL ON FUNCTION claim_next_job_v2(text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION renew_job_lease_v2(bigint, text, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION finish_job_v2(bigint, text, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_next_job_v2(text, text, integer, integer) TO hrms_app;
GRANT EXECUTE ON FUNCTION renew_job_lease_v2(bigint, text, bigint, integer) TO hrms_app;
GRANT EXECUTE ON FUNCTION finish_job_v2(bigint, text, bigint, text, text) TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
