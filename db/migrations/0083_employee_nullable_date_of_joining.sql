-- 0083_employee_nullable_date_of_joining.sql
--
-- A DRAFT may be saved without a date of joining.
--
-- The owner's register carries rows that are a name and a code and nothing
-- else (Panzer, 15 rows: no date of birth, no joining date, no gender). The
-- brief is explicit: those rows import as DRAFT employees with no fabricated
-- date. The column was NOT NULL, so the database itself refused to store what
-- the owner's own file contains.
--
-- WHAT DOES NOT CHANGE: payroll. The run assembler refuses an employee with
-- no date of joining (it already refuses one with no work location), because
-- the payroll days of a person cannot be counted from a date that does not
-- exist. The leave, preflight and validation readers refuse or report it too
-- rather than comparing against the string 'null'.
--
-- EXPAND only: no data is rewritten.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE employees ALTER COLUMN date_of_joining DROP NOT NULL;

COMMENT ON COLUMN employees.date_of_joining IS
  'Null while the employee is a DRAFT. Payroll refuses a run that names an employee without one (the run assembler), and leave, preflight and validation report it; no reader substitutes a date.';

RESET lock_timeout;
RESET statement_timeout;
