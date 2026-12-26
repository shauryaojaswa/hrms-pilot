-- 0094: partial-recovery accounting for loan instalments (overdue & partial-aware) + append-only recovery ledger.
-- Expand phase: nullable add -> idempotent backfill -> validated NOT NULL / range CHECK -> SET NOT NULL -> ledger.
-- Transactional, expand-only. Existing readers of `deducted` remain consistent because trigger bridges
-- `deducted` from `recovered_paisa = total_paisa`. Secondary non-unique index added CONCURRENTLY in 0095.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '180s';

ALTER TABLE employee_loan_instalments ADD COLUMN IF NOT EXISTS recovered_paisa bigint;

-- Idempotent backfill (only touches NULL rows). For very large tables (>1M rows) run bounded batches outside one tx per runbook.
UPDATE employee_loan_instalments
   SET recovered_paisa = CASE WHEN deducted THEN total_paisa ELSE 0 END
 WHERE recovered_paisa IS NULL;

ALTER TABLE employee_loan_instalments ALTER COLUMN recovered_paisa SET DEFAULT 0;
ALTER TABLE employee_loan_instalments ADD CONSTRAINT employee_loan_instalments_recovered_not_null_chk
  CHECK (recovered_paisa IS NOT NULL) NOT VALID;
ALTER TABLE employee_loan_instalments VALIDATE CONSTRAINT employee_loan_instalments_recovered_not_null_chk;
ALTER TABLE employee_loan_instalments ALTER COLUMN recovered_paisa SET NOT NULL;

ALTER TABLE employee_loan_instalments ADD CONSTRAINT employee_loan_instalments_recovered_range_chk
  CHECK (recovered_paisa >= 0 AND recovered_paisa <= total_paisa) NOT VALID;
ALTER TABLE employee_loan_instalments VALIDATE CONSTRAINT employee_loan_instalments_recovered_range_chk;

CREATE TABLE loan_instalment_recoveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  employee_id      uuid NOT NULL,
  instalment_id    uuid NOT NULL,
  run_id           uuid NOT NULL,
  recovered_paisa  bigint NOT NULL CHECK (recovered_paisa > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_id, instalment_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, instalment_id) REFERENCES employee_loan_instalments (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);

ALTER TABLE loan_instalment_recoveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE loan_instalment_recoveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON loan_instalment_recoveries
  USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));
GRANT SELECT, INSERT ON loan_instalment_recoveries TO hrms_app; -- append-only

-- SECURITY INVOKER + FOR NO KEY UPDATE (prevents FK FOR KEY SHARE deadlock while serializing concurrent partial recoveries).
CREATE OR REPLACE FUNCTION apply_loan_instalment_recovery() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  li record;
  emp uuid;
  new_rec bigint;
BEGIN
  SELECT i.total_paisa, i.recovered_paisa, i.loan_id
    INTO li
    FROM public.employee_loan_instalments i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.instalment_id
   FOR NO KEY UPDATE OF i;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'employee_loan_instalments row % not visible in current tenant/self-service scope', NEW.instalment_id USING ERRCODE = '42501';
  END IF;

  SELECT l.employee_id INTO emp
    FROM public.employee_loans l
   WHERE l.tenant_id = NEW.tenant_id AND l.id = li.loan_id;

  IF emp IS NULL OR emp <> NEW.employee_id THEN
    RAISE EXCEPTION 'recovery employee_id % does not match loan instalment employee %', NEW.employee_id, emp USING ERRCODE = '23503';
  END IF;

  IF li.recovered_paisa + NEW.recovered_paisa > li.total_paisa THEN
    RAISE EXCEPTION 'recovery % exceeds remaining instalment balance % for instalment %', NEW.recovered_paisa, (li.total_paisa - li.recovered_paisa), NEW.instalment_id
      USING ERRCODE = '23514';
  END IF;

  new_rec := li.recovered_paisa + NEW.recovered_paisa;
  UPDATE public.employee_loan_instalments
     SET recovered_paisa = new_rec,
         deducted = (new_rec = total_paisa),
         deducted_run_id = CASE WHEN new_rec = total_paisa THEN NEW.run_id ELSE NULL END
   WHERE tenant_id = NEW.tenant_id AND id = NEW.instalment_id;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION apply_loan_instalment_recovery() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apply_loan_instalment_recovery() TO hrms_app;

CREATE TRIGGER loan_instalment_recoveries_apply
  AFTER INSERT ON loan_instalment_recoveries
  FOR EACH ROW EXECUTE FUNCTION apply_loan_instalment_recovery();

CREATE TRIGGER loan_instalment_recoveries_no_update
  BEFORE UPDATE OR DELETE ON loan_instalment_recoveries
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
