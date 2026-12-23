-- 0086_salary_components.sql
--
-- O5: the per-company salary component catalogue.
--
-- WHY THIS EXISTS
--
-- Until now a component existed only inside an employee's salary version: the
-- same code could mean "HRA" for one employee and something else for the next,
-- there was no company-wide vocabulary, and a formula could only be checked
-- when a structure was authored. `salary_components` is that vocabulary: one
-- row per version of one component, owned by the tenant.
--
-- EFFECTIVE-DATED, NEVER EDITED IN PLACE
--
-- A component is versioned by `valid_from` / `valid_to`, exactly like the
-- company's other configuration. A change is a NEW row with a NEW id that
-- closes the previous version (`valid_to = new valid_from - 1`); the old row
-- keeps its amounts, its formula and its history. That is why there is no
-- DELETE grant: a catalogue version is a record of what payroll saw, and it is
-- retired by closing it, not by deleting it.
--
-- WHAT THIS DOES
--   1. Creates `salary_components` (RLS enabled AND forced, tenant-leading
--      primary key, no DELETE grant).
--   2. Seeds the owner's starter set for every tenant that already exists,
--      effective from 2020-01-01. A tenant created afterwards is seeded by the
--      API from the same list (salary-components.service.ts), so both paths
--      produce the same rows.
--
-- The runner wraps each migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE salary_components (
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  -- The stable key payroll formulas refer to. Upper-case, and it never
  -- changes on an existing row: a version is a new row, not an edit.
  code           text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{0,31}$'),
  label          text NOT NULL CHECK (length(trim(label)) > 0),
  kind           text NOT NULL CHECK (kind IN ('EARNING', 'DEDUCTION', 'EMPLOYER')),
  source         text NOT NULL CHECK (source IN ('FIXED', 'FORMULA')),
  formula        text,
  rounding       text NOT NULL CHECK (rounding IN (
                   'PAISE_HALF_UP', 'PAISE_HALF_EVEN', 'RUPEE_HALF_UP', 'RUPEE_CEIL', 'RUPEE_FLOOR'
                 )),
  -- Apply LOP / service proration to this component.
  prorate        boolean NOT NULL DEFAULT true,
  -- Absorbs the rounding residual so component sums tie out exactly.
  balancing      boolean NOT NULL DEFAULT false,
  -- The legal character of the payment (WageCharacter): it decides whether
  -- the amount is wages for PF/ESI/bonus/gratuity. The vocabulary lives in
  -- the engine and the API, not in a CHECK here, so a new character is a code
  -- change and not a migration.
  wage_character text NOT NULL,
  exempt_under   text NOT NULL DEFAULT 'NONE',
  -- The column this component prints in, in the owner's salary register.
  export_column  text CHECK (export_column IS NULL OR length(export_column) <= 80),
  sort_order     bigint NOT NULL DEFAULT 0,
  -- A retired component keeps its history: deactivating is not deleting.
  active         boolean NOT NULL DEFAULT true,
  valid_from     date NOT NULL,
  valid_to       date CHECK (valid_to IS NULL OR valid_to >= valid_from),
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- The tenant-leading key the RLS policy and every lookup use.
  PRIMARY KEY (tenant_id, id),
  -- One version of a code per effective date: two rows for the same code on
  -- the same day would be two answers to the same question.
  UNIQUE (tenant_id, code, valid_from),
  -- A FORMULA component without a formula cannot be computed; refuse it in
  -- the database as well as in the API.
  CHECK (source <> 'FORMULA' OR (formula IS NOT NULL AND length(trim(formula)) > 0))
);

COMMENT ON TABLE salary_components IS
  'The company''s salary component vocabulary, effective-dated. A change is a new row that closes the previous version; versions are never deleted.';
COMMENT ON COLUMN salary_components.code IS
  'Stable upper-case key payroll formulas refer to (for example BASIC or HRA). It never changes on an existing row.';
COMMENT ON COLUMN salary_components.wage_character IS
  'The legal character of the payment (WageCharacter). It decides whether the amount is wages for PF, ESI, bonus and gratuity; the API exposes it as `character`.';
COMMENT ON COLUMN salary_components.valid_from IS
  'The first day this version applies. A later version closes it with valid_to = the day before its own valid_from.';
COMMENT ON COLUMN salary_components.active IS
  'False when the company retires the component. The history is kept; the component is simply no longer offered.';

ALTER TABLE salary_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE salary_components FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON salary_components
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

-- Read, create and update. NO DELETE: a version is closed, never removed.
GRANT SELECT, INSERT, UPDATE ON salary_components TO hrms_app;

-- The lookup every read makes: this tenant's versions of a code, newest first.
CREATE INDEX salary_components_code_idx
  ON salary_components (tenant_id, code, valid_from);

-- ───────────────────────── the starter set ─────────────────────────
--
-- The owner's own component vocabulary. It is the SQL twin of
-- STARTER_SALARY_COMPONENTS in salary-components.service.ts: the migration
-- seeds the tenants that exist today, the API seeds a tenant created
-- afterwards, and both produce the same rows from the same list.
--
-- Effective from 2020-01-01 so the set covers every payroll period a tenant
-- can ask about, not only the day the migration ran.
INSERT INTO salary_components
  (tenant_id, code, label, kind, source, rounding, prorate, balancing,
   wage_character, exempt_under, sort_order, valid_from)
SELECT t.id, v.code, v.label, v.kind, v.source, v.rounding, v.prorate, v.balancing,
       v.wage_character, v.exempt_under, v.sort_order, DATE '2020-01-01'
  FROM tenants t
  CROSS JOIN (VALUES
    ('BASIC',             'Basic + DA',        'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'BASIC',               'NONE', 10),
    ('STIPEND',           'Stipend',           'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'SPECIAL_ALLOWANCE',   'NONE', 20),
    ('HRA',               'HRA',               'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'HOUSE_ACCOMMODATION', 'HRA',  30),
    ('MOBILE',            'Mobile',            'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'SPECIAL_ALLOWANCE',   'NONE', 40),
    ('TA',                'TA',                'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'CONVEYANCE',          'NONE', 50),
    ('WASHING_ALLOWANCE', 'Washing Allowance', 'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'SPECIAL_EXPENSE',     'NONE', 60),
    ('OTHER',             'Other earning',     'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'SPECIAL_ALLOWANCE',   'NONE', 70),
    ('STATUTORY_BONUS',   'Statutory_ Bonus',  'EARNING',   'FIXED', 'PAISE_HALF_UP', true,  false, 'STATUTORY_BONUS',     'NONE', 80),
    ('EMP_PF',            'Emp_PF',            'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 90),
    ('EMP_ESIC',          'Emp_Esic',          'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 100),
    ('PT',                'PT',                'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 110),
    ('LWF',               'LWF',               'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 120),
    ('TDS',               'TDS',               'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 130),
    ('ADVANCE',           'Advance',           'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 140),
    ('OTHER_DEDUCTION',   'Other deduction',   'DEDUCTION', 'FIXED', 'PAISE_HALF_UP', false, false, 'BASIC',               'NONE', 150),
    ('CO_PF',             'Co_PF',             'EMPLOYER',  'FIXED', 'PAISE_HALF_UP', true,  false, 'BASIC',               'NONE', 160),
    ('CO_ESIC',           'CO_ESIC',           'EMPLOYER',  'FIXED', 'PAISE_HALF_UP', true,  false, 'BASIC',               'NONE', 170),
    ('CO_LWF',            'CO_LWF',            'EMPLOYER',  'FIXED', 'PAISE_HALF_UP', true,  false, 'BASIC',               'NONE', 180),
    ('GRATUITY',          'Gratuity',          'EMPLOYER',  'FIXED', 'PAISE_HALF_UP', true,  false, 'BASIC',               'NONE', 190)
  ) AS v(code, label, kind, source, rounding, prorate, balancing, wage_character, exempt_under, sort_order)
ON CONFLICT (tenant_id, code, valid_from) DO NOTHING;

-- The settings above are session level once the transaction ends, and the
-- runner reuses one connection for every migration: they must not leak into
-- the next file.
RESET lock_timeout;
RESET statement_timeout;
