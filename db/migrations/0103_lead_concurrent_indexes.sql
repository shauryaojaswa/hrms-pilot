-- 0103_lead_concurrent_indexes.sql
-- Secondary non-unique index for 0102 ledger, built CONCURRENTLY outside a
-- transaction (same pattern as 0095 / 0088, zero new squawk findings).

-- migrate:no-transaction

-- migrate:split
SET lock_timeout = '3s';
SET statement_timeout = '120s';

-- migrate:split
CREATE INDEX CONCURRENTLY IF NOT EXISTS employee_perquisite_inputs_emp_period_idx
  ON employee_perquisite_inputs (tenant_id, employee_id, period_start);

-- migrate:split
CREATE INDEX CONCURRENTLY IF NOT EXISTS ecr_filing_records_month_idx
  ON ecr_filing_records (tenant_id, wage_month);

-- migrate:split
RESET lock_timeout;
RESET statement_timeout;
