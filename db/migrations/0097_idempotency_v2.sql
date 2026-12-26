-- 0097: idempotency keys — fencing, failure metadata, and bounded TTL cleanup.
-- Expand-only, transactional. attempt_no is the fencing token for claim
-- takeover/completion; existing rows start at attempt 1. The batched cleanup
-- function is SECURITY INVOKER and tenant-scoped through app_current_tenant(),
-- so RLS confines a tenant to its own keys. IN_PROGRESS keys are never deleted
-- by TTL (claim staleness/fencing governs those).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS attempt_no bigint NOT NULL DEFAULT 1;
-- Version label is a tiny enum-like value (1 = legacy v1 hash, 2 = canonical V2); the 16-bit range is intentional.
-- squawk-ignore prefer-bigint-over-smallint
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS request_hash_version smallint NOT NULL DEFAULT 1;
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS failure_kind text;
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS updated_at timestamptz;

GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO hrms_app;

CREATE OR REPLACE FUNCTION cleanup_idempotency_keys(
  p_older_than interval,
  p_batch_limit integer DEFAULT 5000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_limit integer;
  v_deleted integer;
BEGIN
  IF p_older_than IS NULL OR p_older_than <= interval '0' THEN
    RAISE EXCEPTION 'p_older_than must be a positive interval';
  END IF;
  v_limit := LEAST(GREATEST(COALESCE(p_batch_limit, 5000), 1), 10000);
  WITH doomed AS (
    SELECT ctid
      FROM idempotency_keys
     WHERE tenant_id = app_current_tenant()
       AND state IN ('COMPLETED', 'FAILED')
       AND created_at < now() - p_older_than
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM idempotency_keys k
   USING doomed d
   WHERE k.ctid = d.ctid
     AND k.tenant_id = app_current_tenant()
     AND k.state IN ('COMPLETED', 'FAILED')
     AND k.created_at < now() - p_older_than;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION cleanup_idempotency_keys(interval, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cleanup_idempotency_keys(interval, integer) TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
