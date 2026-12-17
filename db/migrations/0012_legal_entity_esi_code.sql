-- 0012_legal_entity_esi_code.sql
-- The ESIC registration code appears on payslips and on the ESIC contribution
-- file, so an establishment needs to record it next to its PF code.
ALTER TABLE legal_entities ADD COLUMN IF NOT EXISTS esi_code text;
