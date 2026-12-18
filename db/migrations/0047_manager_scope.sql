-- 0047: manager reporting line. An employee may have a manager (another
-- employee in the same tenant). NULL means no manager / top of the tree.
-- Tenant-safe FK so a row can never point at another tenant's employee.
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS manager_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'employees_manager_fk'
  ) THEN
    ALTER TABLE employees
      ADD CONSTRAINT employees_manager_fk
      FOREIGN KEY (tenant_id, manager_id) REFERENCES employees (tenant_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS employees_manager_idx
  ON employees (tenant_id, manager_id);

-- cycle prevention is enforced in the API (self-reference and loops), because
-- a SQL CHECK cannot traverse the chain. RLS is unchanged: employees already
-- has tenant_isolation + FORCE RLS.