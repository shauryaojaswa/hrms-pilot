-- 0096: starter HRA salary-component character fix (F-17 / F-40).
--
-- Why: the starter catalogue (0086) seeded code 'HRA' with wage_character
-- 'HOUSE_ACCOMMODATION'. Under Code on Wages s.2(y) the second-proviso limb is
-- specifically HRA (clause (f)), alongside conveyance/award/overtime — house
-- accommodation perquisite is a different concept. Starter HRA components carry
-- character 'HRA' (still EXCLUDED from the 50% exclusion pool, exemptUnder 'HRA',
-- and now correctly inside payment wages' second proviso and arrears character).
--
-- Effective-dated & non-destructive: never edits or rewrites historical rows.
-- Existing open starter rows are closed at 2026-12-25 and a NEW version with
-- wage_character = 'HRA' is opened from 2026-12-26 (same label/formula/order).
-- Historical employee_salary_versions are deliberately NOT touched.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

WITH closed AS (
  UPDATE salary_components
     SET valid_to = DATE '2026-12-25'
   WHERE code = 'HRA'
     AND wage_character = 'HOUSE_ACCOMMODATION'
     AND exempt_under = 'HRA'
     AND valid_to IS NULL
     AND valid_from <= DATE '2026-12-25'
  RETURNING tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
            exempt_under, export_column, sort_order, active
)
INSERT INTO salary_components
  (tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
   wage_character, exempt_under, export_column, sort_order, active, valid_from)
SELECT tenant_id, code, label, kind, source, formula, rounding, prorate, balancing,
       'HRA', exempt_under, export_column, sort_order, active, DATE '2026-12-26'
  FROM closed
ON CONFLICT (tenant_id, code, valid_from) DO NOTHING;

RESET lock_timeout;
RESET statement_timeout;
