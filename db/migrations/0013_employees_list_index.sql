-- 0013_employees_list_index.sql
-- The employee list is the most-read screen and the most-requested endpoint
-- (the load test showed it as the dominant read). It sorts by created_at
-- DESC within a tenant; without this index every page is a sort over the whole
-- tenant's employees.
CREATE INDEX IF NOT EXISTS employees_tenant_created_idx
  ON employees (tenant_id, created_at DESC);
