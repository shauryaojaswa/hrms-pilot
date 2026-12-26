-- 0095_algorithm_secondary_indexes.sql
-- Secondary non-unique indexes for the 0093/0094 ledgers, built CONCURRENTLY outside a transaction.
-- Follows 0088 pattern verbatim (squawk refuses plain CREATE INDEX even on brand-new tables; honest answer
-- is a concurrent build, not a baseline edit). Every statement uses IF NOT EXISTS so re-running after a
-- failed piece is safe.

-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '120s';

-- migrate:split
-- Open deferred Rule 13 balances for one employee, oldest source period first (carry-forward consumption order).
CREATE INDEX CONCURRENTLY IF NOT EXISTS payroll_deduction_deferrals_emp_open_idx
  ON payroll_deduction_deferrals (tenant_id, employee_id, source_period_end)
  WHERE status = 'OPEN';

-- migrate:split
-- Recovery audit trail per instalment (oldest first).
CREATE INDEX CONCURRENTLY IF NOT EXISTS loan_instalment_recoveries_tenant_instalment_idx
  ON loan_instalment_recoveries (tenant_id, instalment_id, created_at);

-- migrate:split
-- Session-level settings must not leak into subsequent migrations on the reused runner connection.
RESET lock_timeout;
RESET statement_timeout;
