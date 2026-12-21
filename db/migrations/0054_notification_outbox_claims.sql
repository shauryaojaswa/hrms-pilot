-- 0054_notification_outbox_claims.sql
-- The notification outbox can be CLAIMED, and a notification that was not
-- sent can no longer be recorded as sent.
--
-- THE GAP
--
-- `notifications` (0010) IS the outbox: a producer INSERTs a QUEUED row and
-- something else delivers it. Two things were missing.
--
-- 1. NOTHING COULD CLAIM A ROW. `sendPending()` reads ONE tenant's QUEUED
--    rows and sends them, so it needs a tenant id - and in production it was
--    reachable only from an HTTP endpoint, so nothing drained the outbox on
--    a schedule. The worker claims payroll jobs through `claim_next_job`
--    (0008); the notification outbox had no equivalent, and a queued
--    notification could sit QUEUED for ever.
--
-- 2. A ROW HAD NO WAY TO SAY "THIS WAS NOT SENT". The status vocabulary was
--    QUEUED / SENT / FAILED and nothing else, and the default transport
--    reported a provider message id for every message - so every row became
--    SENT, including the ones no provider ever saw. A notification that was
--    not delivered now stays QUEUED with the reason on the row, which is
--    what the status vocabulary already allows: QUEUED means "still owed".
--
-- WHAT THIS ADDS - EXPAND ONLY
--
-- No column is dropped, no constraint is changed, no row is rewritten and no
-- policy is touched: the table keeps its shape and its row-level security.
-- Four columns are added:
--
--   lease_until      when the claim expires - a worker that died releases it
--   lease_worker     who holds the claim
--   claim_count      how many times the row has been claimed (observability)
--   next_attempt_at  when the row may be tried again (the retry schedule)
--
-- and ONE function, `claim_pending_notifications(...)`: the cross-tenant
-- door, exactly like `claim_next_job`. It leases due rows across tenants and
-- returns ONLY (id, tenant_id) - never a recipient, a subject or a body - so
-- the message itself is only ever read inside the tenant transaction, where
-- row-level security applies. The owner of the function must have BYPASSRLS
-- (the migration role), as for every other SECURITY DEFINER function here.
--
-- WHY NOT A NEW TABLE
--
-- The outbox already exists and it is the `notifications` table. A separate
-- claims table would be a second source of truth for the same fact ("this
-- message is owed") and would need its own tenant-safe composite FK back to
-- `notifications (tenant_id, id)` - a lock on two live tables for no gain.
-- The lease columns are the same pattern the `jobs` table already uses
-- (lease_until / worker_id / attempts, 0008), so the worker learns one
-- mechanism instead of two.
--
-- THE INDEX
--
-- The claim scans the QUEUED rows across tenants, so the queue index that
-- leads with tenant_id cannot serve it. A new index is built CONCURRENTLY,
-- which cannot run inside a transaction block, so this file is applied outside
-- one and in pieces (the runner sends each piece on its own). The lock and the
-- statement are bounded: a migration must not queue behind a long
-- transaction.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- The lease columns. `NOT NULL DEFAULT` on a new column is a metadata-only
-- change in Postgres 11 and later: no table scan, no rewrite, and every
-- existing row keeps the meaning it had (a row that was queued before this
-- migration is due immediately).
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS lease_worker text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS claim_count bigint NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now();

-- migrate:split
-- An interrupted concurrent build leaves an INVALID index behind, and
-- `CREATE INDEX IF NOT EXISTS` would then skip the real one - so the invalid
-- one is dropped first and the migration can be re-run.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'notifications_due_idx'
       AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX IF EXISTS notifications_due_idx';
  END IF;
END $$;

-- migrate:split
-- The due queue: the rows that are waiting, in the order they are owed.
CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_due_idx
  ON notifications (next_attempt_at, created_at, id)
  WHERE status = 'QUEUED';

-- migrate:split
-- The cross-tenant claim: the ONE door through row-level security, exactly
-- like `claim_next_job` (0008).
--
-- It leases at most `p_limit` due rows - QUEUED, due, and not held by a live
-- lease - and returns only their id and tenant. SKIP LOCKED means two workers
-- never claim the same row. The message body is NOT returned: the worker
-- reads it afterwards, inside the tenant's own transaction.
CREATE OR REPLACE FUNCTION claim_pending_notifications(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 300,
  p_limit integer DEFAULT 100
) RETURNS TABLE(notification_id uuid, notification_tenant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT n.id
      FROM notifications n
     WHERE n.status = 'QUEUED'
       AND n.next_attempt_at <= now()
       AND (n.lease_until IS NULL OR n.lease_until < now())
     ORDER BY n.next_attempt_at, n.created_at, n.id
     LIMIT greatest(p_limit, 1)
       FOR UPDATE SKIP LOCKED
  )
  UPDATE notifications n
     SET lease_until = now() + make_interval(secs => p_lease_seconds),
         lease_worker = p_worker_id,
         claim_count = n.claim_count + 1
    FROM due d
   WHERE n.id = d.id
  RETURNING n.id, n.tenant_id;
END $function$;

REVOKE ALL ON FUNCTION claim_pending_notifications(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_pending_notifications(text, integer, integer) TO hrms_app;

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
