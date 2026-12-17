-- 0027: mid-month exit and full-and-final settlement run kinds.
--
-- A run that is not a normal calendar-month run must be distinguishable by
-- run_kind rather than by overloading the period. Full-and-final settlement is
-- its own kind so a locked monthly run is never restated to carry terminal
-- dues.

ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_run_kind_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_run_kind_check
  CHECK (run_kind IN (
    'REGULAR', 'OFF_CYCLE', 'ARREARS', 'SUPPLEMENTARY',
    'SETTLEMENT', 'FINAL_SETTLEMENT', 'FULL_AND_FINAL', 'FNF'
  ));
