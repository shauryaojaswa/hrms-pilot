-- 0092_payroll_lines_rounding_adjustment_signed.sql
--
-- Root cause: `compute.ts` emits the proration reconciliation residual as
-- component `ROUNDING_ADJUSTMENT` with `kind = 'EARNING'` because it is real pay
-- (it IS included in `grossPaise` and `tdsTaxablePaise`, unlike `INFORMATIONAL`
-- lines such as `LOP_IMPACT` which explain proration without changing pay).
--
-- Migration 0005 assumed negative proration residuals were informational and
-- wrote `CHECK (amount_paisa >= 0 OR kind = 'INFO')`. Whenever proration with
-- several rounded components produces a NEGATIVE residual and no `balancing`
-- component can absorb it, `ROUNDING_ADJUSTMENT` is pushed with `kind = 'EARNING'`
-- and a negative `amount_paisa`, which violated 0005's constraint:
-- synchronous runs answered HTTP 400 `DB_23514` and async worker writes failed.
--
-- This is an expand-only relax: ordinary EARNING / DEDUCTION / EMPLOYER money
-- lines remain strictly non-negative, INFORMATIONAL lines stored as `INFO` stay
-- signed, and ONLY `ROUNDING_ADJUSTMENT` (kept with `kind = 'EARNING'` so register
-- columns, per-day rates and statement gross all tie to the paisa) may also be
-- signed.
--
-- Lock safety: added NOT VALID (enforced immediately for new rows without a
-- table scan), then VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE — does not block
-- reads or writes). Every row that satisfied 0005 also satisfies this wider check.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE payroll_lines
  DROP CONSTRAINT IF EXISTS payroll_lines_amount_paisa_check;

ALTER TABLE payroll_lines
  ADD CONSTRAINT payroll_lines_amount_paisa_check
  CHECK (amount_paisa >= 0 OR kind = 'INFO' OR component_code = 'ROUNDING_ADJUSTMENT') NOT VALID;

ALTER TABLE payroll_lines
  VALIDATE CONSTRAINT payroll_lines_amount_paisa_check;

RESET lock_timeout;
RESET statement_timeout;
