-- 0008_worker_and_outbox_hardening.sql
-- From the ecosystem design review (docs/architecture/ECOSYSTEM-DESIGN.md):
--
-- The worker claims jobs across ALL tenants, but row-level security on `jobs`
-- deliberately hides other tenants' rows from the app role. Rather than give
-- the worker the owner role (which would expose every tenant's data), the ONE
-- cross-tenant door is a SECURITY DEFINER function that leases exactly one job
-- at a time and returns its tenant_id. The worker then opens a normal tenant
-- transaction (withTenant) to do the work — every business query stays under RLS.
--
-- Also adds: job heartbeat + worker identity (dead-worker lease reclaim), outbox
-- retry scheduling, and an outbox dead-letter table.

-- ───────────────────────── jobs: worker identity & heartbeat ─────────────────────────

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS worker_id text;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS failed_reason text;

-- Cross-tenant claim ordering (the tenant-leading index stays for tenant-scoped reads).
CREATE INDEX IF NOT EXISTS jobs_claim_global_idx ON jobs (queue, run_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS jobs_lease_expiry_idx ON jobs (lease_until) WHERE status = 'LEASED';

-- ───────────────────────── job claim / lease / completion ─────────────────────────
-- Owner of these functions must have BYPASSRLS (the migration role).

CREATE OR REPLACE FUNCTION claim_next_job(
  p_queue text,
  p_worker_id text,
  p_lease_seconds int DEFAULT 300,
  p_max_attempts int DEFAULT 5
) RETURNS TABLE (job_id bigint, job_tenant_id uuid, job_payload jsonb, job_attempts int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
     AND j.status = 'PENDING'
     AND j.run_at <= now()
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
END $$;

CREATE OR REPLACE FUNCTION renew_job_lease(p_job_id bigint, p_worker_id text, p_lease_seconds int)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_ok boolean;
BEGIN
  UPDATE jobs
     SET lease_until = now() + make_interval(secs => p_lease_seconds), heartbeat_at = now(), updated_at = now()
   WHERE id = p_job_id AND worker_id = p_worker_id AND status = 'LEASED'
   RETURNING true INTO v_ok;
  RETURN coalesce(v_ok, false);
END $$;

CREATE OR REPLACE FUNCTION finish_job(
  p_job_id bigint,
  p_worker_id text,
  p_status text,
  p_error text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_ok boolean;
BEGIN
  IF p_status NOT IN ('DONE', 'FAILED') THEN
    RAISE EXCEPTION 'finish_job: status must be DONE or FAILED';
  END IF;
  UPDATE jobs
     SET status = p_status,
         lease_until = NULL,
         last_error = p_error,
         failed_reason = CASE WHEN p_status = 'FAILED' THEN coalesce(p_error, 'failed') ELSE NULL END,
         updated_at = now()
   WHERE id = p_job_id AND worker_id = p_worker_id AND status = 'LEASED'
   RETURNING true INTO v_ok;
  RETURN coalesce(v_ok, false);
END $$;

-- A lease that expired (worker died) becomes claimable again.
CREATE OR REPLACE FUNCTION reclaim_expired_leases(p_queue text)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_count int;
BEGIN
  UPDATE jobs
     SET status = 'PENDING', worker_id = NULL, lease_until = NULL, updated_at = now()
   WHERE queue = p_queue AND status = 'LEASED' AND lease_until < now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION claim_next_job(text, text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION renew_job_lease(bigint, text, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION finish_job(bigint, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION reclaim_expired_leases(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_next_job(text, text, int, int) TO hrms_app;
GRANT EXECUTE ON FUNCTION renew_job_lease(bigint, text, int) TO hrms_app;
GRANT EXECUTE ON FUNCTION finish_job(bigint, text, text, text) TO hrms_app;
GRANT EXECUTE ON FUNCTION reclaim_expired_leases(text) TO hrms_app;

-- ───────────────────────── outbox: retry schedule + dead letter ─────────────────────────

ALTER TABLE outbox ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error text;
CREATE INDEX IF NOT EXISTS outbox_due_idx ON outbox (next_attempt_at) WHERE delivered_at IS NULL;

CREATE TABLE IF NOT EXISTS outbox_dead_letter (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  outbox_id     bigint NOT NULL,
  topic         text NOT NULL,
  payload       jsonb NOT NULL,
  attempts      int NOT NULL,
  last_error    text,
  failed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbox_dead_letter_tenant_idx ON outbox_dead_letter (tenant_id, failed_at DESC);

ALTER TABLE outbox_dead_letter ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_dead_letter FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON outbox_dead_letter
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT ON outbox_dead_letter TO hrms_app;

-- ───────────────────────── test/ops tenant purge ─────────────────────────
-- Append-only triggers reject DELETE for everyone — including the owner — so
-- integration tests cannot clean up with plain DELETEs. This is the ONE
-- sanctioned way to remove a tenant: a SECURITY DEFINER function that (a) only
-- accepts tenants whose name carries a test prefix unless explicitly forced,
-- (b) disables triggers for the duration of its own transaction, and (c) is
-- never granted to the runtime role.
CREATE OR REPLACE FUNCTION purge_tenant(p_tenant_id uuid, p_allow_real boolean DEFAULT false)
RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_name text;
  v_total int := 0;
  v_rows int;
  t text;
  v_tables text[];
BEGIN
  SELECT name INTO v_name FROM tenants WHERE id = p_tenant_id;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'purge_tenant: tenant % does not exist', p_tenant_id;
  END IF;
  IF NOT p_allow_real
     AND v_name NOT LIKE '\_\_verify\_%' ESCAPE '\'
     AND v_name NOT LIKE 'it\_%' ESCAPE '\' THEN
    RAISE EXCEPTION
      'purge_tenant: refusing to purge "%" — only test tenants (prefix "__verify_" or "it_") may be purged without force',
      v_name;
  END IF;

  -- Every table that carries tenant_id, discovered rather than hardcoded so new
  -- migrations cannot leave orphaned rows behind.
  SELECT array_agg(c.relname ORDER BY c.relname)
    INTO v_tables
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
     );

  PERFORM set_config('session_replication_role', 'replica', true);
  FOREACH t IN ARRAY v_tables LOOP
    EXECUTE format('DELETE FROM %I WHERE tenant_id = $1', t) USING p_tenant_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
  END LOOP;
  PERFORM set_config('session_replication_role', 'origin', true);

  DELETE FROM tenants WHERE id = p_tenant_id;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION purge_tenant(uuid, boolean) FROM PUBLIC;
