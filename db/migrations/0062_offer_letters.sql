-- 0062_offer_letters.sql
-- The offer letter: the record of what the employer offered (design §3.3).
--
-- WHY THIS FILE EXISTS
--
-- A letter is EVIDENCE. It says what was offered, to whom, for how much, on
-- what terms, and it is shown to the employee. So it is stored as a row with
-- its own content, its own digests and its own signature - not as a PDF that
-- only exists in a bucket.
--
-- THE NUMBERS ARE NOT TYPED
--
-- The letter's compensation is the effective salary version's own figures,
-- read from the database when the letter is issued. The row keeps the salary
-- version it was derived from, so a later revision cannot silently change
-- what was offered.
--
-- THE CONTENT, AND WHY IT IS STORED
--
-- `content` is the letter's substance: the employer, the employee, the
-- compensation lines, the dates and the terms. It is stored so that the
-- letter can be re-rendered, re-checked and read without the bucket, and so
-- that the digest has something to be a digest OF.
--
-- THE TWO DIGESTS
--
--   content_sha256  the digest of the CONTENT - what the signature covers;
--   render_sha256   the digest of the RENDERED BYTES - what was actually
--                   stored and shown.
--
-- Both are recomputable, so both are checkable. The signature verification
-- recomputes the first, re-derives the signature from it, and compares the
-- stored bytes with the second. A letter whose content changed, whose
-- signature was edited, or whose bytes were replaced fails one of the three.
--
-- THE STATUS VOCABULARY
--
--   GENERATED     the letter exists, with its tamper-evident record;
--   ACKNOWLEDGED  the employee accepted it (a `letter_acceptances` row);
--   ESIGNED       a LICENSED provider signed it.
--
-- ESIGNED is impossible without a provider: the check below refuses it
-- unless the row names a provider that is not the noop's 'none'. That is the
-- same lock the document vault keeps on a VERIFIED document (design §4.4),
-- and it is why the letter's own signature block says "tamper-evident
-- record" and not "signed" (design §5(e)).
--
-- The lock and the statement are bounded: a migration must not queue behind a
-- long transaction.

SET lock_timeout = '3s';
SET statement_timeout = '30s';

CREATE TABLE employee_letters (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  employee_id      uuid NOT NULL,
  -- The kind of document. One value today; the vocabulary is closed so that
  -- a new kind cannot be invented by a caller.
  kind             text NOT NULL CHECK (kind IN ('OFFER')),
  -- The letter's own number, unique inside the tenant.
  letter_number    text NOT NULL,
  -- The salary version the compensation was taken from.
  salary_version_id uuid,
  -- The letter's substance, as issued.
  content          jsonb NOT NULL,
  content_sha256   text NOT NULL,
  render_sha256    text NOT NULL,
  -- The object, not the bytes: the key, the name, the size and the digest.
  s3_key           text,
  file_name        text,
  size_bytes       bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  -- The status vocabulary above.
  status           text NOT NULL DEFAULT 'GENERATED'
                   CHECK (status IN ('GENERATED', 'ACKNOWLEDGED', 'ESIGNED')),
  -- THE SIGNATURE. A digest over the content, the signer and the time - a
  -- tamper-evident record, and NOT a digital signature under the IT Act
  -- 2000 (design §5(e)). The method says what was done; the surfaces say
  -- what it is worth.
  signature_method text NOT NULL,
  signature_digest text NOT NULL,
  signature_signer_id uuid NOT NULL,
  signature_signer_role text NOT NULL,
  signature_signed_at timestamptz NOT NULL,
  -- The eSign provider, when one exists. NULL today: no provider is
  -- configured and none may be configured until the owner has licensed one.
  provider_id      text,
  provider_ref     text,
  generated_by     uuid NOT NULL,
  generated_at     timestamptz NOT NULL DEFAULT now(),
  accepted_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, letter_number),
  -- Tenant-safe composite foreign keys: a letter can never name another
  -- tenant's employee or another tenant's salary version.
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id),
  FOREIGN KEY (tenant_id, salary_version_id) REFERENCES employee_salary_versions (tenant_id, id),
  -- THE LOCK. An ESIGNED letter must name a real provider, and the noop's
  -- 'none' is never one.
  CONSTRAINT employee_letters_esigned_needs_provider
    CHECK (status <> 'ESIGNED'
           OR (provider_id IS NOT NULL AND length(trim(provider_id)) > 0 AND provider_id <> 'none')),
  CONSTRAINT employee_letters_provider_not_none
    CHECK (provider_id IS NULL OR provider_id <> 'none'),
  -- A letter that is in the bucket says where it is.
  CONSTRAINT employee_letters_stored_has_object
    CHECK (s3_key IS NULL OR (file_name IS NOT NULL AND size_bytes IS NOT NULL))
);

-- ───────────────────────── the acceptance ─────────────────────────
-- The employee's assent, as a record (design §5(e)).
--
-- It is APPEND-ONLY: an acceptance is a moment, and a moment does not
-- change. It says who accepted (the session's user), what they typed, which
-- bytes they accepted (the digest), and when.
--
-- It is NOT a signature. The label on every surface is "electronic
-- acceptance - not a digital signature", and the audit action is
-- `letter.accepted` and never `letter.signed`.
CREATE TABLE letter_acceptances (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  letter_id      uuid NOT NULL,
  employee_id    uuid NOT NULL,
  -- The session's user: who accepted.
  actor_user_id  uuid NOT NULL,
  -- The name the employee typed.
  signer_name    text NOT NULL CHECK (length(trim(signer_name)) > 0),
  -- The digest of the bytes that were accepted.
  letter_sha256  text NOT NULL,
  accepted_at    timestamptz NOT NULL DEFAULT now(),
  request_id     text,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, letter_id) REFERENCES employee_letters (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES employees (tenant_id, id)
);

-- ───────────────────────── row-level security ─────────────────────────
-- The tenant rule AND the employee rule (design §2.1): an administrator's
-- transaction sees the tenant, a self transaction sees one employee.
ALTER TABLE employee_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_letters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON employee_letters
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

ALTER TABLE letter_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE letter_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON letter_acceptances
  USING (tenant_id = app_current_tenant()
         AND (app_current_employee() IS NULL OR employee_id = app_current_employee()))
  WITH CHECK (tenant_id = app_current_tenant()
              AND (app_current_employee() IS NULL OR employee_id = app_current_employee()));

-- ───────────────────────── privileges ─────────────────────────
-- A letter is written once and is not edited: the content, the digests and
-- the signature are what they were when it was issued. Only the status moves
-- (GENERATED -> ACKNOWLEDGED -> ESIGNED), and the acceptance record is
-- append-only.
GRANT SELECT, INSERT, UPDATE ON employee_letters TO hrms_app;
REVOKE DELETE ON employee_letters FROM hrms_app;

GRANT SELECT, INSERT ON letter_acceptances TO hrms_app;
REVOKE DELETE ON letter_acceptances FROM hrms_app;

CREATE TRIGGER letter_acceptances_append_only
  BEFORE UPDATE OR DELETE ON letter_acceptances
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- The letter's substance and its signature are frozen. A letter that could
-- be edited after issue would prove nothing.
CREATE FUNCTION guard_employee_letter_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.letter_number IS DISTINCT FROM OLD.letter_number
     OR NEW.salary_version_id IS DISTINCT FROM OLD.salary_version_id
     OR NEW.content IS DISTINCT FROM OLD.content
     OR NEW.content_sha256 IS DISTINCT FROM OLD.content_sha256
     OR NEW.render_sha256 IS DISTINCT FROM OLD.render_sha256
     OR NEW.signature_method IS DISTINCT FROM OLD.signature_method
     OR NEW.signature_digest IS DISTINCT FROM OLD.signature_digest
     OR NEW.signature_signer_id IS DISTINCT FROM OLD.signature_signer_id
     OR NEW.signature_signer_role IS DISTINCT FROM OLD.signature_signer_role
     OR NEW.signature_signed_at IS DISTINCT FROM OLD.signature_signed_at
     OR NEW.generated_by IS DISTINCT FROM OLD.generated_by
     OR NEW.generated_at IS DISTINCT FROM OLD.generated_at THEN
    RAISE EXCEPTION 'employee_letters: a letter is evidence - issue a new one instead of editing it';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER employee_letters_guard
  BEFORE UPDATE ON employee_letters
  FOR EACH ROW EXECUTE FUNCTION guard_employee_letter_columns();
