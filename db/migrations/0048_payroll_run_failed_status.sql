-- 0048: a failed payroll run must be RECORDABLE.
--
-- Migration 0026 added the FAILED state to payroll_runs (a run that could
-- not be computed had to be able to say so), and 0035 re-created the status
-- constraint for the release flow - and in doing so dropped FAILED again:
--
--   0026: CHECK (status IN (..., 'SUPERSEDED','FAILED'))
--   0035: CHECK (status IN (..., 'VOIDED','SUPERSEDED'))       <- FAILED gone
--
-- The consequence only appears on real infrastructure: when the worker
-- exhausted its attempts and tried to mark the run failed, the UPDATE was
-- refused by the constraint -
--
--   ERROR: new row for relation "payroll_runs" violates check constraint
--   "payroll_runs_status_check"
--
-- - so the run stayed in COMPUTING forever, and the failure reason was
-- lost. The worker logged the error and moved on, which is exactly the
-- failure mode this constraint change was supposed to prevent.
--
-- This is a NEW migration rather than an edit to 0035: migrations are
-- immutable once applied, and the deployed database has 0035's checksum
-- recorded. The fix restores the FAILED state and nothing else - the
-- release flow's own states (PUBLISHED) stay allowed.
--
-- The constraint is dropped and re-added with the full set of states, so a
-- run can be in any state the application can actually write.

ALTER TABLE payroll_runs DROP CONSTRAINT IF EXISTS payroll_runs_status_check;
ALTER TABLE payroll_runs
  ADD CONSTRAINT payroll_runs_status_check
  CHECK (status IN (
    'DRAFT',
    'COMPUTING',
    'COMPUTED',
    'PENDING_APPROVAL',
    'APPROVED',
    'LOCKED',
    'PUBLISHED',
    'VOIDED',
    'SUPERSEDED',
    'FAILED'
  ));
