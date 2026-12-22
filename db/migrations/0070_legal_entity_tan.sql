-- 0070: the employer's TAN, for the tax certificate.
--
-- The tax certificate (Form 16 for FY 2025-26 and earlier, Form 130 from
-- FY 2026-27 under the Income-tax Act 2025) names the employer the way the
-- statute does: by PAN and by TAN. `legal_entities.pan` has been there since
-- the first migration; `tan` never was.
--
-- So Part B of the certificate printed "Not recorded" for the TAN - a real
-- document, issued to a real employee, with an empty box where the employer's
-- tax account number belongs. The renderer refused to invent one, which was
-- right, and the gap was visible rather than hidden. This closes it.
--
-- Expand only: a new NULLABLE column reads no existing row differently, every
-- certificate produced before this migration still says "Not recorded", and no
-- code has to change to keep working. Nothing is backfilled - a TAN that is
-- guessed is worse than one that is absent.
--
-- RLS is already enabled and forced on this table with the tenant_isolation
-- policy, and hrms_app already holds SELECT/INSERT/UPDATE/DELETE on it, so no
-- privilege or policy change is needed.

-- The runner wraps each migration in its own transaction: these bounds apply
-- here and nowhere else.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE legal_entities ADD COLUMN tan text;

COMMENT ON COLUMN legal_entities.tan IS
  'The employer''s Tax Account Number (TAN), for the tax certificate. Null when the tenant has not recorded it - the certificate then says "Not recorded" rather than printing an empty box.';
