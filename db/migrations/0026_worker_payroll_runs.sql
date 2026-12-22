-- 0026: worker-driven payroll runs (progress, chunking, failure state).

ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS total_employee_count int NOT NULL DEFAULT 0;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS computed_employee_count int NOT NULL DEFAULT 0;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS chunk_size int;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS failed_at timestamptz;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS failure_reason text;

-- Allow a run to end in a FAILED state that explains what went wrong.
ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_status_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_status_check
  CHECK (status IN ('DRAFT','COMPUTING','COMPUTED','PENDING_APPROVAL','APPROVED','LOCKED','VOIDED','SUPERSEDED','FAILED'));
