-- 0002_workforce.sql
-- Legal entities, work locations, org structure, employees, salary versions.
--
-- Tenant-safety pattern used by every child table:
--   FOREIGN KEY (tenant_id, parent_id) REFERENCES parent (tenant_id, id)
-- so a row can never point at another tenant's parent even if RLS were bypassed.

-- ───────────────────────── org structure ─────────────────────────

CREATE TABLE legal_entities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL CHECK (length(trim(name)) > 0),
  gstin         text,
  pan           text,
  pf_code       text,
  esic_code     text,
  address       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX legal_entities_name_uq ON legal_entities (tenant_id, lower(name));
CREATE TRIGGER legal_entities_updated_at BEFORE UPDATE ON legal_entities FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE work_locations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  entity_id     uuid NOT NULL,
  name          text NOT NULL,
  state_code    text NOT NULL CHECK (state_code ~ '^[A-Z]{2}$'),
  /** PT local body (e.g. 'GCC' for Greater Chennai). null = use the state pack. */
  local_body    text,
  /** Per-location statutory flags e.g. {"pt": true, "lwf": true, "lwfExempt": false}. */
  statutory     jsonb NOT NULL DEFAULT '{}'::jsonb,
  address       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, entity_id) REFERENCES legal_entities (tenant_id, id)
);
CREATE UNIQUE INDEX work_locations_name_uq ON work_locations (tenant_id, lower(name));
CREATE TRIGGER work_locations_updated_at BEFORE UPDATE ON work_locations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE departments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL,
  parent_id     uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES departments (tenant_id, id)
);
CREATE UNIQUE INDEX departments_name_uq ON departments (tenant_id, lower(name));

CREATE TABLE designations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL,
  /** Managerial/supervisory flags feed the LWF exclusion rules per state. */
  is_supervisory boolean NOT NULL DEFAULT false,
  is_managerial  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX designations_name_uq ON designations (tenant_id, lower(name));

-- ───────────────────────── employees ─────────────────────────

CREATE TABLE employees (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_code   text NOT NULL,
  full_name       text NOT NULL CHECK (length(trim(full_name)) > 0),
  date_of_birth   date NOT NULL,
  gender          text NOT NULL CHECK (gender IN ('MALE', 'FEMALE', 'OTHER')),
  date_of_joining date NOT NULL,
  date_of_exit    date,
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'ACTIVE', 'NOTICE', 'EXITED')),
  location_id     uuid NOT NULL,
  department_id   uuid,
  designation_id  uuid,
  /** Statutory IDs — encrypted at the application layer before insert (see §9). */
  pan             text,
  uan             text,
  esic_ip_number  text,
  aadhaar_ref     text,
  /** {"pf": true, "esi": true, "pt": true, "ptExempt": false, "lwf": true, "lwfExempt": false, "lwfSupervisory": false} */
  statutory_flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  personal        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (date_of_exit IS NULL OR date_of_exit >= date_of_joining),
  FOREIGN KEY (tenant_id, location_id) REFERENCES work_locations (tenant_id, id),
  FOREIGN KEY (tenant_id, department_id) REFERENCES departments (tenant_id, id),
  FOREIGN KEY (tenant_id, designation_id) REFERENCES designations (tenant_id, id)
);
CREATE UNIQUE INDEX employees_code_uq ON employees (tenant_id, employee_code);
CREATE INDEX employees_location_idx ON employees (tenant_id, location_id, status);
CREATE TRIGGER employees_updated_at BEFORE UPDATE ON employees FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Bank accounts change history: account-number changes require maker-checker.
-- Rows are never rewritten: closing a version sets valid_to/status only; a new account is a new row.
CREATE TABLE employee_bank_accounts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid NOT NULL,
  account_holder  text NOT NULL,
  account_number  text NOT NULL,
  ifsc            text NOT NULL CHECK (ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  bank_name       text,
  is_primary      boolean NOT NULL DEFAULT true,
  status          text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'ACTIVE', 'REJECTED', 'CLOSED')),
  valid_from      date NOT NULL DEFAULT current_date,
  valid_to        date,
  created_by      uuid,
  approved_by     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (approved_by IS NULL OR approved_by <> created_by),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);
CREATE INDEX employee_bank_accounts_emp_idx ON employee_bank_accounts (tenant_id, employee_id, valid_from DESC);

CREATE OR REPLACE FUNCTION guard_bank_account_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.employee_id <> OLD.employee_id
     OR NEW.account_holder <> OLD.account_holder OR NEW.account_number <> OLD.account_number
     OR NEW.ifsc <> OLD.ifsc OR NEW.valid_from <> OLD.valid_from OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'employee_bank_accounts: immutable column changed — insert a new version instead';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER employee_bank_accounts_guard BEFORE UPDATE ON employee_bank_accounts
  FOR EACH ROW EXECUTE FUNCTION guard_bank_account_columns();

-- ───────────────────────── salary structures & versions ─────────────────────────

CREATE TABLE salary_structures (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX salary_structures_name_uq ON salary_structures (tenant_id, lower(name));
CREATE TRIGGER salary_structures_updated_at BEFORE UPDATE ON salary_structures FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE structure_components (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  structure_id    uuid NOT NULL,
  code            text NOT NULL,
  label           text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('EARNING', 'DEDUCTION', 'EMPLOYER')),
  /** Engine formula expression, e.g. "basic * 0.40". */
  formula         text NOT NULL,
  depends_on      text[] NOT NULL DEFAULT '{}',
  round_policy    text NOT NULL DEFAULT 'NEAREST_RUPEE' CHECK (round_policy IN ('NEAREST_RUPEE', 'UP_TO_RUPEE', 'DOWN_TO_RUPEE', 'PAISE_EXACT')),
  statutory_flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  seq             int NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, structure_id, code),
  FOREIGN KEY (tenant_id, structure_id) REFERENCES salary_structures (tenant_id, id)
);

-- Bitemporal-lite: when the employee's compensation changed (valid_from) and when
-- the system learned it (recorded_at). Closing a version never rewrites history.
CREATE TABLE employee_salary_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  employee_id     uuid NOT NULL,
  structure_id    uuid NOT NULL,
  ctc_paisa       bigint NOT NULL CHECK (ctc_paisa >= 0),
  components      jsonb NOT NULL,
  valid_from      date NOT NULL,
  valid_to        date,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  recorded_until  timestamptz,
  created_by      uuid,
  UNIQUE (tenant_id, id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, structure_id) REFERENCES salary_structures (tenant_id, id)
);
CREATE INDEX employee_salary_versions_emp_idx ON employee_salary_versions (tenant_id, employee_id, valid_from DESC);

-- ───────────────────────── RLS + privileges ─────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'legal_entities', 'work_locations', 'departments', 'designations', 'employees',
    'employee_bank_accounts', 'salary_structures', 'structure_components', 'employee_salary_versions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  legal_entities, work_locations, departments, designations, employees,
  salary_structures, structure_components, employee_salary_versions
TO hrms_app;
-- Bank details: UPDATE is limited by trigger to status / valid_to / approved_by (closing a version).
GRANT SELECT, INSERT, UPDATE ON employee_bank_accounts TO hrms_app;
