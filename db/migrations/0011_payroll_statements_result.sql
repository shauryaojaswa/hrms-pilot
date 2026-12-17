-- 0011_payroll_statements_result.sql
-- Store the engine result alongside the statement.
--
-- A payslip is generated long after the run is computed — when an employee
-- downloads it, when a manager re-prints it, when a dispute arrives. Rebuilding
-- it from the money lines alone loses the parts that make a payslip answer
-- questions: payable days, LOP days, the proration factor, statutory wages and
-- the per-line trace. Storing the result (bigints serialized as strings) keeps
-- the payslip byte-identical to what was computed, forever.
ALTER TABLE payroll_statements ADD COLUMN IF NOT EXISTS result jsonb;
