-- 0005_payroll_lines_signed_informational.sql
-- The engine's proration reconciliation can be NEGATIVE: when the rounded
-- component sum exceeds the proration target, the residual lands on the
-- ROUNDING_ADJUSTMENT line with a negative amount.
--
-- Money lines (EARNING / DEDUCTION / EMPLOYER) stay non-negative — a negative
-- earning would be a bug. Only INFORMATIONAL lines may carry a signed amount.
ALTER TABLE payroll_lines DROP CONSTRAINT IF EXISTS payroll_lines_amount_paisa_check;
ALTER TABLE payroll_lines ADD CONSTRAINT payroll_lines_amount_paisa_check
  CHECK (amount_paisa >= 0 OR kind = 'INFO');
