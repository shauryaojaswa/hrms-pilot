-- 0038_encrypt_identifiers.sql
-- Encrypt statutory identifiers at rest (AES-256-GCM v1 envelopes written by the
-- application; v2pg AES-256-CBC+HMAC-SHA256 envelopes may be written by this
-- migration's backfill). Idempotent: values already starting with 'v1:' or
-- 'v2pg:' are never touched.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Helper: encrypt one value as a v2pg envelope (AES-256-CBC + HMAC-SHA256,
-- encrypt-then-mac, authenticated). The key is read from the GUC
-- hrms.identifier_encryption_key (base64 or hex, 32 bytes). Returns NULL for
-- NULL input and returns the value unchanged when it is already encrypted.
CREATE OR REPLACE FUNCTION hrms_encrypt_identifier_v2pg(plain text, key_raw text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  key_bytes bytea;
  enc_key bytea;
  mac_key bytea;
  iv bytea;
  ct bytea;
  mac bytea;
BEGIN
  IF plain IS NULL THEN
    RETURN NULL;
  END IF;
  IF plain LIKE 'v1:%' OR plain LIKE 'v2pg:%' THEN
    RETURN plain; -- idempotent: never double-encrypt
  END IF;
  IF key_raw IS NULL OR length(trim(key_raw)) = 0 THEN
    RAISE EXCEPTION 'hrms.identifier_encryption_key GUC is not set (needed to encrypt existing identifiers)';
  END IF;

  -- Accept hex (64 chars) or base64.
  IF trim(key_raw) ~ '^[0-9a-fA-F]{64}$' THEN
    key_bytes := decode(trim(key_raw), 'hex');
  ELSE
    key_bytes := decode(trim(key_raw), 'base64');
  END IF;
  IF length(key_bytes) <> 32 THEN
    RAISE EXCEPTION 'identifier encryption key must be 32 bytes (base64 or hex)';
  END IF;

  enc_key := digest(key_bytes || convert_to('enc', 'utf8'), 'sha256');
  mac_key := digest(key_bytes || convert_to('mac', 'utf8'), 'sha256');
  iv := gen_random_bytes(16);
  ct := encrypt(convert_to(plain, 'utf8'), enc_key, 'aes-cbc/pad:pkcs');
  mac := hmac(iv || ct, mac_key, 'sha256');

  RETURN 'v2pg:' || encode(iv, 'base64') || ':' || encode(mac, 'base64') || ':' || encode(ct, 'base64');
END;
$$;

DO $$
DECLARE
  k text;
  bad bigint;
BEGIN
  k := current_setting('hrms.identifier_encryption_key', true);

  SELECT count(*) INTO bad FROM employees
   WHERE (pan IS NOT NULL AND pan NOT LIKE 'v1:%' AND pan NOT LIKE 'v2pg:%')
      OR (uan IS NOT NULL AND uan NOT LIKE 'v1:%' AND uan NOT LIKE 'v2pg:%')
      OR (esic_ip_number IS NOT NULL AND esic_ip_number NOT LIKE 'v1:%' AND esic_ip_number NOT LIKE 'v2pg:%')
      OR (aadhaar_ref IS NOT NULL AND aadhaar_ref NOT LIKE 'v1:%' AND aadhaar_ref NOT LIKE 'v2pg:%');

  IF bad > 0 THEN
    IF k IS NULL OR length(trim(k)) = 0 THEN
      RAISE EXCEPTION '0038_encrypt_identifiers: % row(s) have unencrypted identifiers and hrms.identifier_encryption_key is not set. '
        'Set the GUC (or pre-encrypt with the app crypto) then re-run. The migration is idempotent.', bad;
    END IF;

    UPDATE employees SET
      pan = hrms_encrypt_identifier_v2pg(pan, k),
      uan = hrms_encrypt_identifier_v2pg(uan, k),
      esic_ip_number = hrms_encrypt_identifier_v2pg(esic_ip_number, k),
      aadhaar_ref = hrms_encrypt_identifier_v2pg(aadhaar_ref, k)
    WHERE (pan IS NOT NULL AND pan NOT LIKE 'v1:%' AND pan NOT LIKE 'v2pg:%')
       OR (uan IS NOT NULL AND uan NOT LIKE 'v1:%' AND uan NOT LIKE 'v2pg:%')
       OR (esic_ip_number IS NOT NULL AND esic_ip_number NOT LIKE 'v1:%' AND esic_ip_number NOT LIKE 'v2pg:%')
       OR (aadhaar_ref IS NOT NULL AND aadhaar_ref NOT LIKE 'v1:%' AND aadhaar_ref NOT LIKE 'v2pg:%');
  END IF;
END;
$$;

-- The helper is no longer needed after the backfill; keep schema tidy.
DROP FUNCTION IF EXISTS hrms_encrypt_identifier_v2pg(text, text);
