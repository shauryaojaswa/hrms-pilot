-- 0077: the tenant's own employee fields, and the owner's columns that had
-- nowhere typed to live.
--
-- WHY THIS FILE EXISTS
--
-- A company must be able to define its own employee fields: "shift pattern",
-- "vehicle number", "blood group" - the fields an Indian HR team actually
-- keeps, which no single product can guess. Until now the only place for
-- them was `employees.personal`, an untyped jsonb bag: no name, no type, no
-- option list, no way to say a field is required, and no way to filter on
-- it. A company that wanted "vehicle number" as a first-class field had to
-- invent its own convention and keep it in its head.
--
-- `employee_field_definitions` is TENANT DATA, not code: the rows say which
-- fields this company has, what they are called, what they hold and whether
-- the employee may be saved without them. The definitions belong to the
-- company that wrote them, they are row-level-security scoped like every
-- other tenant table, and a company that never touches the screen still has
-- the SYSTEM set (below).
--
-- THE OWNER'S OWN COLUMNS
--
-- The owner's first questions about a new hire are their father's name, their
-- mobile number, their PF account number, their employment type and their
-- address. All five were in `personal` - the untyped bag - or nowhere at all,
-- and a payslip or a Form 16 that needs the PF account number had nothing to
-- read. They get TYPED COLUMNS here:
--
--   father_name        the name printed on the statutory forms
--   mobile             the number the company calls on
--   employment_type    REGULAR / APPRENTICE_NAPS / APPRENTICE_NATS / ...
--   pf_account_number  encrypted at the application layer, exactly like the
--                      UAN (a PF account number is a statutory identifier)
--   address            permanent and present, as an object
--
-- `personal` is NOT touched: it keeps working exactly as it did, and nothing
-- that reads it changes.
--
-- EXPAND ONLY
--
-- Every column here is new and nullable (or defaulted with an empty object),
-- so no existing row reads differently after this migration and no table is
-- rewritten. The definitions are seeded for the tenants that exist today;
-- a tenant created afterwards is seeded by the API (the same rows, from the
-- same list - see employee-fields.service.ts).
--
-- The runner wraps each migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ───────────────────────── the definitions ─────────────────────────
--
-- `sort_order` is a bigint, not an int: the squawk gate refuses a 32-bit
-- integer column, and an ordering key has no business being near the int
-- limit.
--
-- There is NO inline UNIQUE constraint here: the unique index on
-- (tenant_id, field_key) is built CONCURRENTLY in its own migration (0078),
-- because a unique constraint added by ALTER TABLE takes an ACCESS EXCLUSIVE
-- lock and blocks reads and writes while the index is built.
CREATE TABLE employee_field_definitions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  -- The stable name of the field: it is the key of the value bag, so it can
  -- never change once values exist under it.
  field_key           text NOT NULL CHECK (field_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  label               text NOT NULL CHECK (length(trim(label)) > 0),
  section             text NOT NULL CHECK (section IN (
                        'PERSONAL', 'ADDRESS', 'IDENTITY', 'BANK', 'EMPLOYMENT',
                        'DOCUMENTS', 'SALARY', 'CUSTOM'
                      )),
  data_type           text NOT NULL CHECK (data_type IN (
                        'TEXT', 'NUMBER', 'MONEY', 'DATE', 'SELECT', 'MULTISELECT',
                        'BOOLEAN', 'PHONE', 'EMAIL', 'ADDRESS'
                      )),
  -- A SYSTEM field is one the product owns: its key, its type and its
  -- section are fixed, because the code reads it by name. A company may
  -- rename it and re-label it, but it may not turn "Mobile" into a date.
  is_system           boolean NOT NULL DEFAULT false,
  -- The employee may not be saved without this field.
  required_to_save    boolean NOT NULL DEFAULT false,
  -- Payroll reads this field. Recorded as metadata only: the payroll engine
  -- is not changed by this migration and does not read the definitions yet.
  required_for_payroll boolean NOT NULL DEFAULT false,
  -- The closed list of the values a SELECT / MULTISELECT field may hold.
  options             jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_value       jsonb,
  help_text           text,
  sort_order          bigint NOT NULL DEFAULT 0,
  show_in_list        boolean NOT NULL DEFAULT false,
  show_in_export      boolean NOT NULL DEFAULT true,
  -- A retired field keeps its values: deactivating is not deleting.
  active              boolean NOT NULL DEFAULT true,
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE employee_field_definitions IS
  'The company''s own employee fields: one row per field the company has defined, with its label, type and options. SYSTEM rows are the product''s own fields and may not change key, type or section.';
COMMENT ON COLUMN employee_field_definitions.field_key IS
  'The stable key of the field, and the key its value is stored under in employees.custom_fields. Lower-case, and it never changes once values exist.';
COMMENT ON COLUMN employee_field_definitions.is_system IS
  'True for the product''s own fields: their key, data type and section are fixed, because the code reads them by name.';
COMMENT ON COLUMN employee_field_definitions.required_to_save IS
  'True when the employee may not be saved without a value for this field.';
COMMENT ON COLUMN employee_field_definitions.required_for_payroll IS
  'True when payroll is expected to read this field. Metadata only - the engine does not read the definitions yet.';
COMMENT ON COLUMN employee_field_definitions.options IS
  'The closed list of values a SELECT or MULTISELECT field may hold.';
COMMENT ON COLUMN employee_field_definitions.active IS
  'False when the company retires the field. The values are kept; the field is simply no longer offered, and it is hidden from the API unless it is asked for.';
COMMENT ON COLUMN employee_field_definitions.sort_order IS
  'The order the fields appear in, lowest first.';

CREATE TRIGGER employee_field_definitions_updated_at
  BEFORE UPDATE ON employee_field_definitions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── the owner's own columns ─────────────────────────
--
-- All EXPAND: nullable, or defaulted with an empty object, so no existing
-- row reads differently and no table is rewritten.
ALTER TABLE employees ADD COLUMN father_name text;
ALTER TABLE employees ADD COLUMN mobile text;
ALTER TABLE employees
  ADD COLUMN employment_type text
  CHECK (employment_type IS NULL OR employment_type IN (
          'REGULAR', 'APPRENTICE_NAPS', 'APPRENTICE_NATS', 'CONTRACT', 'CONSULTANT', 'INTERN'
        ));
ALTER TABLE employees ADD COLUMN pf_account_number text;
ALTER TABLE employees ADD COLUMN address jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE employees ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN employees.father_name IS
  'The father''s name, as the statutory forms print it. Null when the company has not recorded it.';
COMMENT ON COLUMN employees.mobile IS
  'The employee''s own mobile number. Null when not recorded; it is not a statutory identifier and is stored as given.';
COMMENT ON COLUMN employees.employment_type IS
  'How the employee is engaged: REGULAR, APPRENTICE_NAPS, APPRENTICE_NATS, CONTRACT, CONSULTANT or INTERN. An apprentice carries the derived statutory flags (no PF, no ESI, exempt from PT and LWF, not gratuity-eligible) - the derivation lives in the API, because a flag that depends on a business rule does not belong in a CHECK constraint.';
COMMENT ON COLUMN employees.pf_account_number IS
  'The employee''s PF account number, ENCRYPTED at the application layer exactly like the UAN (a PF account number is a statutory identifier). It is never returned in the clear: the API returns the masked form only.';
COMMENT ON COLUMN employees.address IS
  'The employee''s address: permanent and present, each with line1, line2, city, state and pincode, plus sameAsPermanent. An empty object means no address was recorded.';
COMMENT ON COLUMN employees.custom_fields IS
  'The values of this company''s OWN employee fields, keyed by the field_key of the definition that names them. Every value is validated against the tenant''s field definitions on write.';

-- ───────────────────────── row-level security ─────────────────────────
--
-- The definitions are the company's own: a company never sees another
-- company's fields, and the policy - not a WHERE clause - says so.
ALTER TABLE employee_field_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_field_definitions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_field_definitions
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- ───────────────────────── privileges ─────────────────────────
--
-- Read, create and update. NO DELETE: a field is retired by deactivating it,
-- because the values under it are the company's record of its own people -
-- deleting the definition would leave values nobody can explain.
GRANT SELECT, INSERT, UPDATE ON employee_field_definitions TO hrms_app;

-- ───────────────────────── the system set ─────────────────────────
--
-- Every company starts with the SAME fields, and they are the fields the
-- product reads by name: the ones on the payslip, on the statutory forms and
-- in the employee's own record. They are seeded here for the tenants that
-- exist today; a tenant created after this migration is seeded by the API
-- from the same list (employee-fields.service.ts), and the rows are
-- identical.
--
-- The seeding is an existence check rather than ON CONFLICT: the unique
-- index on (tenant_id, field_key) is built CONCURRENTLY in 0078, after this
-- file, so it does not exist yet at this point in the chain.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    INSERT INTO employee_field_definitions
      (tenant_id, field_key, label, section, data_type, is_system,
       required_to_save, required_for_payroll, options, show_in_list, show_in_export, sort_order)
    SELECT
      t, v.field_key, v.label, v.section, v.data_type, true,
      v.required_to_save, v.required_for_payroll, v.options, v.show_in_list, v.show_in_export, v.sort_order
    FROM (VALUES
      ('full_name',         'Full name',           'PERSONAL',   'TEXT',   true,  true,  '[]'::jsonb, true,  true,  10),
      ('employee_code',     'Employee code',       'EMPLOYMENT', 'TEXT',   false, true,  '[]'::jsonb, true,  true,  20),
      ('date_of_joining',   'Date of joining',     'EMPLOYMENT', 'DATE',   false, true,  '[]'::jsonb, false, true,  30),
      ('date_of_birth',     'Date of birth',       'PERSONAL',   'DATE',   false, false, '[]'::jsonb, false, true,  40),
      ('gender',            'Gender',              'PERSONAL',   'SELECT', false, false, '["MALE","FEMALE","OTHER"]'::jsonb, false, true, 50),
      ('location_id',       'Work location',       'EMPLOYMENT', 'TEXT',   false, true,  '[]'::jsonb, false, true,  60),
      ('father_name',       'Father''s name',      'PERSONAL',   'TEXT',   false, false, '[]'::jsonb, false, true,  70),
      ('mobile',            'Mobile',              'PERSONAL',   'PHONE',  false, false, '[]'::jsonb, false, true,  80),
      ('email',             'Email',               'PERSONAL',   'EMAIL',  false, false, '[]'::jsonb, false, true,  90),
      ('employment_type',   'Employment type',     'EMPLOYMENT', 'SELECT', false, false, '["REGULAR","APPRENTICE_NAPS","APPRENTICE_NATS","CONTRACT","CONSULTANT","INTERN"]'::jsonb, false, true, 100),
      ('address',           'Address',             'ADDRESS',    'ADDRESS', false, false, '[]'::jsonb, false, true, 110),
      ('pan',               'PAN',                 'IDENTITY',   'TEXT',   false, false, '[]'::jsonb, false, true, 120),
      ('uan',               'UAN',                 'IDENTITY',   'TEXT',   false, false, '[]'::jsonb, false, true, 130),
      ('esic_ip_number',    'ESIC number',         'IDENTITY',   'TEXT',   false, false, '[]'::jsonb, false, true, 140),
      ('aadhaar_ref',       'Aadhaar',             'IDENTITY',   'TEXT',   false, false, '[]'::jsonb, false, true, 150),
      ('pf_account_number', 'PF account number',   'IDENTITY',   'TEXT',   false, false, '[]'::jsonb, false, true, 160)
    ) AS v(field_key, label, section, data_type, required_to_save, required_for_payroll,
           options, show_in_list, show_in_export, sort_order)
    WHERE NOT EXISTS (
      SELECT 1 FROM employee_field_definitions d
      WHERE d.tenant_id = t AND d.field_key = v.field_key
    );
  END LOOP;
END $$;

-- The settings above are session level once the transaction ends, and the
-- runner reuses one connection for every migration: they must not leak into
-- the next file.
RESET lock_timeout;
RESET statement_timeout;
