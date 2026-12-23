-- 0079_employee_nullable_payroll_fields.sql
--
-- An employee may be saved as a DRAFT with only a name.
--
-- `date_of_birth`, `gender` and `location_id` were NOT NULL because the first
-- version of the product had one shape of employee: complete, and ready to be
-- paid. The owner's own register does not look like that - one sheet carries
-- name-only rows - and "nothing is compulsory unless the company says so"
-- cannot be true while the database refuses to store a person without a date
-- of birth.
--
-- WHAT THIS DOES NOT DO
--
-- It does not let payroll guess. The readers were audited before this
-- migration and every one of them was changed to REFUSE rather than assume:
--
--   * the run assembler (packages/payroll-runner) refuses a run that names an
--     employee with no work location - an INNER JOIN used to drop that
--     employee silently, which paid them nothing and said nothing;
--   * `ageInYears` returns null for a missing date of birth instead of NaN
--     (NaN defeated every `ageYears === null` guard in the engine, so a
--     Karnataka senior citizen of unknown age was charged the tax they are
--     exempt from);
--   * the engine refuses a professional-tax variant it cannot choose honestly
--     (`PT_INPUT_MISSING`, a BLOCKER) instead of charging the default slab.
--
-- The composite foreign key `(tenant_id, location_id) -> work_locations` needs
-- no change: MATCH SIMPLE is satisfied when the referencing column is NULL.
--
-- EXPAND only: no data is rewritten and no constraint is dropped.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employees ALTER COLUMN date_of_birth DROP NOT NULL;
ALTER TABLE employees ALTER COLUMN gender DROP NOT NULL;
ALTER TABLE employees ALTER COLUMN location_id DROP NOT NULL;

COMMENT ON COLUMN employees.date_of_birth IS
  'Null while the employee is a DRAFT. Payroll needs it only where a state pack is age-banded (Karnataka exempts at 60+); the engine then refuses the run rather than guessing.';
COMMENT ON COLUMN employees.gender IS
  'Null while the employee is a DRAFT. Payroll needs it only where a state pack is gender-split (Maharashtra); the engine then refuses the run rather than guessing.';
COMMENT ON COLUMN employees.location_id IS
  'Null while the employee is a DRAFT. The work location decides the statutory state (PT/LWF), the roster, the holidays and the employer on the payslip, so a run that names an employee without one is refused.';

RESET lock_timeout;
RESET statement_timeout;
