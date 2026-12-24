-- 0091_payroll_period_key_contract.sql
--
-- ADR-022 CONTRACT step: `payroll_periods` identity is `period_key` (start/end),
-- no longer `(tenant_id, year, month)`. Two legitimate cycle windows can start
-- in the same calendar month (a transition window and the anchor window that
-- follows it). The legacy unique was kept in 0087/0088 only until every writer
-- and reader keyed on `period_key`; payroll.service.ts, payroll-cycles.service.ts
-- and worker/main.ts now resolve or insert by `period_key` and never refuse a
-- second window merely for sharing a start month.
--
-- Safety before the drop (refuse rather than guess):
--   1. null period_key rows are backfilled by the exact start/end formula and
--      asserted to be zero;
--   2. the `(tenant_id, period_key)` unique index from 0088 exists and is valid.
-- Also validates `payroll_periods_cycle_fk` (SHARE UPDATE EXCLUSIVE lock during
-- validation; does not block reads or writes) now that its NOT VALID expand step
-- has completed.

SET lock_timeout = '5s';
SET statement_timeout = '60s';

-- Deterministic identity backfill using 0087's exact formula (start/end, never
-- guessed). A collision with an existing period_key aborts the transaction.
UPDATE payroll_periods
   SET period_key = to_char(start_date, 'YYYY-MM-DD') || '/' || to_char(end_date, 'YYYY-MM-DD')
 WHERE period_key IS NULL;

DO $$
DECLARE
  null_keys bigint;
  key_index_valid boolean;
BEGIN
  SELECT count(*) INTO null_keys
    FROM payroll_periods
   WHERE period_key IS NULL;
  IF null_keys > 0 THEN
    RAISE EXCEPTION '0091 refused: % payroll_periods rows still have NULL period_key; run 0087 backfill first', null_keys;
  END IF;

  SELECT pg_index.indisunique AND pg_index.indisvalid
    INTO key_index_valid
    FROM pg_index
   WHERE pg_index.indexrelid = to_regclass('public.payroll_periods_tenant_period_key_uq');
  IF key_index_valid IS NOT TRUE THEN
    RAISE EXCEPTION '0091 refused: unique index payroll_periods_tenant_period_key_uq is missing or not valid';
  END IF;
END $$;

ALTER TABLE payroll_periods
  DROP CONSTRAINT payroll_periods_tenant_id_year_month_key;

ALTER TABLE payroll_periods
  VALIDATE CONSTRAINT payroll_periods_cycle_fk;

RESET lock_timeout;
RESET statement_timeout;
