-- 0016: allow superseded runs.
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_status_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_status_check
  CHECK (status IN ('DRAFT','COMPUTING','COMPUTED','PENDING_APPROVAL','APPROVED','LOCKED','VOIDED','SUPERSEDED'));