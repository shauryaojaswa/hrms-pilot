-- 0098: bounded batched retention for rate_limit_buckets.
-- rate_limit_buckets contains global (tenant_id IS NULL) auth buckets hidden
-- from hrms_app by RLS, so cleanup is the narrowest SECURITY DEFINER door that
-- can delete idle buckets: it ONLY deletes rows whose window_start is older
-- than p_older_than, caps each batch at 10,000 rows, and returns only the
-- number deleted (never keys or tenant ids). search_path is pinned and PUBLIC
-- execute is revoked.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO hrms_app;

CREATE OR REPLACE FUNCTION cleanup_rate_limit_buckets(
  p_older_than interval,
  p_batch_limit integer DEFAULT 5000
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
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
      FROM rate_limit_buckets
     WHERE window_start < now() - p_older_than
     LIMIT v_limit
  )
  DELETE FROM rate_limit_buckets b
   USING doomed d
   WHERE b.ctid = d.ctid
     AND b.window_start < now() - p_older_than;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION cleanup_rate_limit_buckets(interval, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cleanup_rate_limit_buckets(interval, integer) TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
