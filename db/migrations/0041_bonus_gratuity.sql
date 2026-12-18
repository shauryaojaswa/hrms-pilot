-- 0041: statutory bonus run kind + gratuity/bonus support.
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_run_kind_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_run_kind_check
  CHECK (run_kind IN (
    'REGULAR', 'OFF_CYCLE', 'ARREARS', 'SUPPLEMENTARY',
    'SETTLEMENT', 'FINAL_SETTLEMENT', 'FULL_AND_FINAL', 'FNF',
    'BONUS'
  ));