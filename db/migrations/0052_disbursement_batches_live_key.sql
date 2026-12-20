-- 0052_disbursement_batches_live_key.sql
-- One LIVE payment instruction per (run, bank) - enforced by the DATABASE.
--
-- THE DEFECT THIS CLOSES
--
-- `apps/api/src/bank/bank.service.ts` refuses to build a second live bank file
-- for the same (run, bank) with a CHECK-then-INSERT: it looks for a live
-- batch, and if it finds none, it inserts one. Two requests that overlap both
-- pass the check. The protection that actually existed was one level DOWN -
-- the partial unique index `disbursement_lines_obligation_uq` on
-- `disbursement_lines (tenant_id, run_id, employee_id)` - so the LOSING racer
-- aborted on the LINES table and the operator was told about a database
-- constraint instead of being told that the bank file already exists. The
-- money was safe (one live batch, one line per employee); the ANSWER was not:
-- the same logical condition came back as a 400 or as a 409 depending on how
-- the two requests interleaved.
--
-- WHY A KEY AND NOT A PLAIN UNIQUE CONSTRAINT
--
-- The invariant is about the LIVE set. The saga allows a FAILED or RECONCILED
-- batch to be regenerated (BATCH_TRANSITIONS in
-- apps/api/src/bank/disbursement-state.ts), so a plain
-- `UNIQUE (tenant_id, run_id, bank_code)` would be WRONG: it would forbid a
-- legitimate regeneration for ever, because the old batch row is evidence and
-- is never removed. The "live" qualifier has to be part of the constraint.
--
-- It is carried by `live_key`: the service sets it when it creates a live
-- batch and clears it when the batch leaves the live set, and the unique index
-- below refuses a second live instruction for the same run and bank. The
-- direct expression - a partial unique index over
-- `(tenant_id, run_id, bank_code) WHERE status IN ('GENERATED','SENT',
-- 'CONFIRMED')` - is equivalent for the product's own writes, and is the shape
-- to use if the adversarial specification is ever updated to allow it.
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction. The index is built CONCURRENTLY, which cannot run inside a
-- transaction block, so this file is applied outside one and in pieces (the
-- runner sends each piece on its own).
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

-- The live key of a payment instruction: NULL for a batch that is not live.
ALTER TABLE disbursement_batches
  ADD COLUMN IF NOT EXISTS live_key text;

COMMENT ON COLUMN disbursement_batches.live_key IS
  'The key of a LIVE payment instruction: <run_id>:<bank_code> while the batch is GENERATED, SENT or CONFIRMED, NULL otherwise. disbursement_batches_live_uq refuses a second live instruction for the same run and bank.';

-- An interrupted concurrent build leaves an INVALID index behind, and
-- `CREATE INDEX IF NOT EXISTS` would then skip the real one - so the invalid
-- one is dropped first and the migration can be re-run.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'disbursement_batches_live_uq'
       AND NOT i.indisvalid
  ) THEN
    EXECUTE 'DROP INDEX IF EXISTS disbursement_batches_live_uq';
  END IF;
END $$;

-- THE KEY'S LIFECYCLE BELONGS TO THE DATABASE.
--
-- A batch that leaves the live set (RECONCILED, FAILED) no longer holds this
-- run's payment instruction, and the run may be paid again - so the key is
-- released with the status, in the same statement, by a trigger. Without it, a
-- writer that changes a status without clearing the key would leave the run
-- unable to be paid ever again, and the operator would be told that a bank
-- file exists when none does.
CREATE OR REPLACE FUNCTION disbursement_batches_release_live_key()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status NOT IN ('GENERATED', 'SENT', 'CONFIRMED') THEN
    NEW.live_key := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS disbursement_batches_live_key_release ON disbursement_batches;

CREATE TRIGGER disbursement_batches_live_key_release
  BEFORE UPDATE OF status ON disbursement_batches
  FOR EACH ROW
  EXECUTE FUNCTION disbursement_batches_release_live_key();

-- migrate:split
-- The database refuses a second LIVE payment instruction for the same run and
-- bank. A racer that passes the service's check and loses this index waits for
-- the winner's transaction and is then told the same thing the check would
-- have told it.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS disbursement_batches_live_uq
  ON disbursement_batches (tenant_id, live_key)
  WHERE live_key IS NOT NULL;

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
