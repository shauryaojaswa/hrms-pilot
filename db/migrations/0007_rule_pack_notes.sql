-- 0007_rule_pack_notes.sql
-- Rule-packs carry their legal citations in `notes`. Keeping them with the pack
-- in the database means an auditor reading a payslip trace sees the same
-- citations the engine used, even for tenant-authored packs.
ALTER TABLE rule_packs ADD COLUMN IF NOT EXISTS notes text[] NOT NULL DEFAULT '{}';
