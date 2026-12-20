-- 0049_payroll_run_establishment_minimums.sql
-- The establishment-level minimums are EMPLOYER money, and they are money
-- that belongs to the establishment and to no single employee.
--
-- The engine computes two of them:
--   * the EPF admin charge has a floor per establishment per month (₹500 with
--     contributing members, ₹75 without), so the establishment owes a top-up
--     whatever the per-employee collection came to; and
--   * some states levy a minimum employer LWF per establishment.
--
-- Both were reported in their own fields and then left OUT of the employer's
-- total, so every run understated what the employer has to remit. The engine
-- now adds them to `totalEmployerPaise`; these columns carry them on the run
-- so that every reader of the run (the summary, the list, the approval and
-- the lock) reports the same employer cost that the engine computed.
--
-- Expand only: the columns are additive and default to zero, so a run written
-- before this migration still reads back (its establishment minimums are the
-- ones it was computed with — zero — and nothing else changes).
--
-- The lock this takes on a live table is brief, but it is an ACCESS EXCLUSIVE
-- one, so it must not queue behind a long transaction: the lock and the
-- statement are both bounded.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS pf_admin_top_up_paisa bigint NOT NULL DEFAULT 0;

ALTER TABLE payroll_runs
  ADD COLUMN IF NOT EXISTS lwf_employer_min_top_up_paisa bigint NOT NULL DEFAULT 0;

COMMENT ON COLUMN payroll_runs.pf_admin_top_up_paisa IS
  'EPF admin establishment-minimum top-up the employer still owes (paise). Inside the run''s employer cost.';
COMMENT ON COLUMN payroll_runs.lwf_employer_min_top_up_paisa IS
  'Employer LWF establishment-minimum top-up the employer still owes (paise). Inside the run''s employer cost.';
