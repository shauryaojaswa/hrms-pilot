-- 0036_employee_email.sql
-- An employee needs to be REACHABLE: the payslip has to reach them.
--
-- Until now the employee had no address at all - the release fell back to the
-- employee code, which is not an address. The email is personal data: it is
-- stored in its own column (not inside the free-form `personal` jsonb) so it
-- can be found, masked and exported deliberately.
--
-- The format is checked at the edge, not by a constraint that would reject a
-- legacy row: a tenant may have employees who have never given an address.

ALTER TABLE employees ADD COLUMN IF NOT EXISTS email text;

COMMENT ON COLUMN employees.email IS
  'The employee''s work email. Personal data: shown to hr.* callers, used to deliver the payslip.';
