-- 0052_disbursement_batches_live_uq.sql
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
-- WHY A PARTIAL INDEX AND NOT A PLAIN UNIQUE CONSTRAINT
--
-- The invariant is about the LIVE set. The saga allows a FAILED or RECONCILED
-- batch to be regenerated (BATCH_TRANSITIONS in
-- apps/api/src/bank/disbursement-state.ts), and a batch row is evidence that is
-- never removed. A plain `UNIQUE (tenant_id, run_id, bank_code)` would
-- therefore be WRONG: it would forbid a legitimate regeneration for ever,
-- because the released batch row would still be there.
--
-- So the index is PARTIAL: it covers only the live statuses, and a batch that
-- leaves the live set frees the slot again. `status` is the single source of
-- truth - there is no second column that says "live", and therefore no way
-- for two representations of the same fact to disagree. (An earlier draft of
-- this migration carried the live-ness in a `live_key` column maintained by a
-- trigger; a trigger can be disabled, and a column that disagrees with the
-- status leaves a run that can never be paid again. The status alone is
-- enough.)
--
-- The index is built CONCURRENTLY, which cannot run inside a transaction
-- block, so this file is applied outside one and in pieces (the runner sends
-- each piece on its own). The lock and the statement are bounded: a migration
-- must not queue behind a long transaction.
--
-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '30s';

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

-- migrate:split
-- The database refuses a second LIVE payment instruction for the same run and
-- bank. A racer that passes the service's check and loses this index waits for
-- the winner's transaction and is then told the same thing the check would
-- have told it.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS disbursement_batches_live_uq
  ON disbursement_batches (tenant_id, run_id, bank_code)
  WHERE status IN ('GENERATED', 'SENT', 'CONFIRMED');

-- migrate:split
-- The settings above are session level, and the runner reuses one connection
-- for every migration: they must not leak into the next file.
RESET lock_timeout;
RESET statement_timeout;
