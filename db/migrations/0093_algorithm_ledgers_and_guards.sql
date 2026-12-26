-- 0093: payroll algorithm ledgers (Rule 13 deduction deferrals, salary net-pay withhold/release)
--       and online-safe bitemporal-aware salary-version non-overlap trigger guard (base plan F-23).
-- Expand-only, transactional (applied inside a single BEGIN..COMMIT by db/scripts/migrate.mjs).
-- Nullable metadata-only columns; NOT VALID -> VALIDATE CHECKs; bounded lock_timeout & statement_timeout.
-- Trigger creation takes only brief SHARE ROW EXCLUSIVE lock (never ACCESS EXCLUSIVE GiST index build on live table).
-- Pre-deploy gate: migration includes a DO block that refuses to install on dirty current overlaps (atomic rollback).
-- Secondary non-unique indexes on the new tables live in 0095 (CREATE INDEX CONCURRENTLY) so squawk passes with 0 new findings.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- 1. Explicit statutory coverage effective dates on employees (nullable = derive from legacy flags/DOJ with trace).
ALTER TABLE employees ADD COLUMN IF NOT EXISTS epf_member_from date;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS eps_member_from date;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS esic_coverage_from date;
ALTER TABLE employees ADD CONSTRAINT employees_eps_on_or_after_epf_chk
  CHECK (eps_member_from IS NULL OR epf_member_from IS NULL OR eps_member_from >= epf_member_from) NOT VALID;
ALTER TABLE employees VALIDATE CONSTRAINT employees_eps_on_or_after_epf_chk;

-- 2. Business-effective non-overlap guard over CURRENT (system-time open, recorded_until IS NULL) rows only (base F-23).
--    valid_to is inclusive in hrlance (employees.service.ts closes previous version at validFrom - 1 day; importers.service.ts:270 too).
--    daterange(valid_from, valid_to, '[]') treats NULL upper bound as unbounded (open-ended salary version).
--    Advisory lock serializes all concurrent writers for one (tenant, employee) so the first commits and later contenders
--    see committed rows and fail cleanly with SQLSTATE 23P01 (no GiST speculative thundering-herd abort of all contenders).
DO $$
DECLARE
  overlap_count bigint;
BEGIN
  SELECT count(*) INTO overlap_count
    FROM employee_salary_versions a
    JOIN employee_salary_versions b
      ON a.tenant_id = b.tenant_id
     AND a.employee_id = b.employee_id
     AND a.id < b.id
   WHERE a.recorded_until IS NULL
     AND b.recorded_until IS NULL
     AND daterange(a.valid_from, a.valid_to, '[]') && daterange(b.valid_from, b.valid_to, '[]');
  IF overlap_count > 0 THEN
    RAISE EXCEPTION '0093 pre-check failed: % overlapping current employee_salary_versions pairs exist; remediate manually before applying', overlap_count
      USING ERRCODE = '23P01';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION employee_salary_versions_no_overlap() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- Bitemporal closing rows (recorded_until set) and superseded history rows never conflict.
  IF NEW.recorded_until IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- Per-(tenant, employee) transaction-scoped advisory lock (held to COMMIT/ROLLBACK).
  PERFORM pg_advisory_xact_lock(hashtext('salary_versions'), hashtext(NEW.tenant_id::text || ':' || NEW.employee_id::text));

  IF EXISTS (
    SELECT 1
      FROM public.employee_salary_versions v
     WHERE v.tenant_id = NEW.tenant_id
       AND v.employee_id = NEW.employee_id
       AND v.id <> NEW.id
       AND v.recorded_until IS NULL
       AND daterange(v.valid_from, v.valid_to, '[]') && daterange(NEW.valid_from, NEW.valid_to, '[]')
  ) THEN
    RAISE EXCEPTION 'overlapping current salary version interval for employee %', NEW.employee_id
      USING ERRCODE = '23P01';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION employee_salary_versions_no_overlap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION employee_salary_versions_no_overlap() TO hrms_app;

CREATE TRIGGER employee_salary_versions_no_overlap
  BEFORE INSERT OR UPDATE ON employee_salary_versions
  FOR EACH ROW EXECUTE FUNCTION employee_salary_versions_no_overlap();

-- 3. Rule 13 deferred non-statutory deduction balance ledger (Code on Wages s.18(3)/(4), Wages (Central) Rules 2026 Rule 13).
CREATE TABLE payroll_deduction_deferrals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  employee_id        uuid NOT NULL,
  component_code     text NOT NULL CHECK (length(trim(component_code)) > 0),
  source_run_id      uuid NOT NULL,
  source_period_end  date NOT NULL,
  deferred_paise     bigint NOT NULL CHECK (deferred_paise >= 0),
  remaining_paise    bigint NOT NULL CHECK (remaining_paise >= 0 AND remaining_paise <= deferred_paise),
  reason_code        text NOT NULL,
  status             text NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_run_id, employee_id, component_code, reason_code),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, source_run_id) REFERENCES payroll_runs (tenant_id, id),
  CHECK ((status = 'CLOSED') = (remaining_paise = 0))
);

ALTER TABLE payroll_deduction_deferrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_deduction_deferrals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payroll_deduction_deferrals
  USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));
GRANT SELECT, INSERT, UPDATE ON payroll_deduction_deferrals TO hrms_app; -- mutable remaining balance only; no DELETE

CREATE OR REPLACE FUNCTION sync_deduction_deferral_status() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.remaining_paise = 0 THEN NEW.status := 'CLOSED'; ELSE NEW.status := 'OPEN'; END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER payroll_deduction_deferrals_sync_status
  BEFORE INSERT OR UPDATE ON payroll_deduction_deferrals
  FOR EACH ROW EXECUTE FUNCTION sync_deduction_deferral_status();

REVOKE ALL ON FUNCTION sync_deduction_deferral_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_deduction_deferral_status() TO hrms_app;

-- 4. Salary net-pay withhold & release ledgers (net-pay withhold model with CoW s.17 statutory due-date guard).
CREATE TABLE salary_withhold_events (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants(id),
  employee_id              uuid NOT NULL,
  run_id                   uuid NOT NULL,
  withheld_paise           bigint NOT NULL CHECK (withheld_paise > 0),
  released_paise           bigint NOT NULL DEFAULT 0 CHECK (released_paise >= 0 AND released_paise <= withheld_paise),
  withhold_reason          text NOT NULL CHECK (withhold_reason IN ('NEW_JOINER_END_OF_MONTH', 'NOTICE_PERIOD_EXIT', 'STATUTORY_PERMITTED_OTHER')),
  statutory_wage_due_date  date NOT NULL,
  legal_exception_reason   text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, employee_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_runs (tenant_id, id)
);

CREATE TABLE salary_withhold_releases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  event_id         uuid NOT NULL,
  employee_id      uuid NOT NULL,
  release_run_id   uuid NOT NULL,
  released_paise   bigint NOT NULL CHECK (released_paise > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, release_run_id, event_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES salary_withhold_events (tenant_id, id),
  FOREIGN KEY (tenant_id, release_run_id) REFERENCES payroll_runs (tenant_id, id)
);

ALTER TABLE salary_withhold_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE salary_withhold_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON salary_withhold_events
  USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));
GRANT SELECT, INSERT, UPDATE ON salary_withhold_events TO hrms_app;

ALTER TABLE salary_withhold_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE salary_withhold_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON salary_withhold_releases
  USING (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));
GRANT SELECT, INSERT ON salary_withhold_releases TO hrms_app; -- append-only: UPDATE/DELETE not granted to hrms_app

-- SECURITY INVOKER (least privilege: RLS on salary_withhold_events guards tenant & ESS scope).
-- FOR NO KEY UPDATE (not FOR UPDATE): serializes counter updates mutually without conflicting with
-- the FOR KEY SHARE locks that concurrent child INSERTs hold for their foreign keys (prevents 40P01 deadlocks measured with FOR UPDATE).
CREATE OR REPLACE FUNCTION apply_salary_withhold_release() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  ev record;
BEGIN
  SELECT e.employee_id, e.withheld_paise, e.released_paise
    INTO ev
    FROM public.salary_withhold_events e
   WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.event_id
   FOR NO KEY UPDATE OF e;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'salary_withhold_events row % not visible in current tenant/self-service scope', NEW.event_id USING ERRCODE = '42501';
  END IF;
  IF ev.employee_id <> NEW.employee_id THEN
    RAISE EXCEPTION 'release employee_id % does not match withholding event employee_id %', NEW.employee_id, ev.employee_id USING ERRCODE = '23503';
  END IF;
  IF ev.released_paise + NEW.released_paise > ev.withheld_paise THEN
    RAISE EXCEPTION 'release % exceeds remaining withheld balance % for event %', NEW.released_paise, (ev.withheld_paise - ev.released_paise), NEW.event_id
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.salary_withhold_events
     SET released_paise = released_paise + NEW.released_paise
   WHERE tenant_id = NEW.tenant_id AND id = NEW.event_id;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION apply_salary_withhold_release() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apply_salary_withhold_release() TO hrms_app;

CREATE TRIGGER salary_withhold_releases_apply
  AFTER INSERT ON salary_withhold_releases
  FOR EACH ROW EXECUTE FUNCTION apply_salary_withhold_release();

CREATE TRIGGER salary_withhold_releases_no_update
  BEFORE UPDATE OR DELETE ON salary_withhold_releases
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
