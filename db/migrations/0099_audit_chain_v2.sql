-- 0099: audit chain v2 preimage + hash_version tagging.
--
-- Existing rows are labelled hash_version = 1 (the constant default is
-- metadata-only on PG17) and keep verifying with the EXACT legacy preimage
-- from 0001_platform.sql. New rows written by writeAuditLog insert
-- hash_version = 2, which hashes an injective, domain-separated, UTF-8
-- byte-length-prefixed preimage and an integer epoch-microsecond timestamp
-- independent of session TimeZone. Both versions remain linked through
-- prev_hash, so chains can mix v1 and v2 rows safely.
--
-- The preimage/hash helpers are shared by the trigger and the verification
-- query so the two can never drift. They are not SECURITY DEFINER.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Version label is a tiny enum-like value (1 = legacy v1 preimage, 2 = V2 preimage); the 16-bit range is intentional.
-- squawk-ignore prefer-bigint-over-smallint
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS hash_version smallint NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION audit_preimage_v2(
  p_prev_hash text,
  p_tenant_id uuid,
  p_actor_id uuid,
  p_action text,
  p_entity text,
  p_entity_id text,
  p_before_text text,
  p_after_text text,
  p_recorded_at timestamptz
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT
    'domain|V' || octet_length(convert_to('HRMS_AUDIT_V2', 'UTF8'))::text || ':' || 'HRMS_AUDIT_V2'
    || '|prev|' || CASE WHEN p_prev_hash IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_prev_hash, 'UTF8'))::text || ':' || p_prev_hash END
    || '|tenant|' || CASE WHEN p_tenant_id IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_tenant_id::text, 'UTF8'))::text || ':' || p_tenant_id::text END
    || '|actor_null|' || CASE WHEN p_actor_id IS NULL THEN '1' ELSE '0' END
    || '|actor|' || CASE WHEN p_actor_id IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_actor_id::text, 'UTF8'))::text || ':' || p_actor_id::text END
    || '|action|' || CASE WHEN p_action IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_action, 'UTF8'))::text || ':' || p_action END
    || '|entity|' || CASE WHEN p_entity IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_entity, 'UTF8'))::text || ':' || p_entity END
    || '|entity_id_null|' || CASE WHEN p_entity_id IS NULL THEN '1' ELSE '0' END
    || '|entity_id|' || CASE WHEN p_entity_id IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_entity_id, 'UTF8'))::text || ':' || p_entity_id END
    || '|before_null|' || CASE WHEN p_before_text IS NULL THEN '1' ELSE '0' END
    || '|before|' || CASE WHEN p_before_text IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_before_text, 'UTF8'))::text || ':' || p_before_text END
    || '|after_null|' || CASE WHEN p_after_text IS NULL THEN '1' ELSE '0' END
    || '|after|' || CASE WHEN p_after_text IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(p_after_text, 'UTF8'))::text || ':' || p_after_text END
    || '|recorded_us|' || CASE WHEN p_recorded_at IS NULL THEN 'N'
        ELSE 'V' || octet_length(convert_to(floor(extract(epoch FROM p_recorded_at) * 1000000)::bigint::text, 'UTF8'))::text
             || ':' || floor(extract(epoch FROM p_recorded_at) * 1000000)::bigint::text END
$$;

CREATE OR REPLACE FUNCTION audit_entry_hash_v2(
  p_prev_hash text,
  p_tenant_id uuid,
  p_actor_id uuid,
  p_action text,
  p_entity text,
  p_entity_id text,
  p_before_text text,
  p_after_text text,
  p_recorded_at timestamptz
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT encode(
    sha256(convert_to(
      audit_preimage_v2(
        p_prev_hash, p_tenant_id, p_actor_id, p_action, p_entity,
        p_entity_id, p_before_text, p_after_text, p_recorded_at
      ),
      'UTF8'
    )),
    'hex'
  )
$$;

-- Legacy v1 hash (exact formula from 0001_platform.sql). STABLE, not
-- IMMUTABLE, because timestamptz::text legitimately depends on session
-- TimeZone; v2 does not use that cast at all.
CREATE OR REPLACE FUNCTION audit_entry_hash_v1(
  p_prev_hash text,
  p_tenant_id uuid,
  p_actor_id uuid,
  p_action text,
  p_entity text,
  p_entity_id text,
  p_before_text text,
  p_after_text text,
  p_recorded_at timestamptz
)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT encode(
    sha256(convert_to(
      coalesce(p_prev_hash, '') || '|' || p_tenant_id::text || '|' ||
      coalesce(p_actor_id::text, '') || '|' || p_action || '|' || p_entity || '|' ||
      coalesce(p_entity_id, '') || '|' || coalesce(p_before_text, '') || '|' ||
      coalesce(p_after_text, '') || '|' || p_recorded_at::text,
      'UTF8'
    )),
    'hex'
  )
$$;

CREATE OR REPLACE FUNCTION audit_entry_hash_for_row(
  p_hash_version integer,
  p_prev_hash text,
  p_tenant_id uuid,
  p_actor_id uuid,
  p_action text,
  p_entity text,
  p_entity_id text,
  p_before_text text,
  p_after_text text,
  p_recorded_at timestamptz
)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_hash_version = 2 THEN audit_entry_hash_v2(
      p_prev_hash, p_tenant_id, p_actor_id, p_action, p_entity,
      p_entity_id, p_before_text, p_after_text, p_recorded_at
    )
    ELSE audit_entry_hash_v1(
      p_prev_hash, p_tenant_id, p_actor_id, p_action, p_entity,
      p_entity_id, p_before_text, p_after_text, p_recorded_at
    )
  END
$$;

CREATE OR REPLACE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE prev text;
BEGIN
  -- Serialise appends per tenant so the chain cannot fork.
  PERFORM pg_advisory_xact_lock(hashtext('audit_log'), hashtext(NEW.tenant_id::text));
  SELECT entry_hash INTO prev FROM audit_log WHERE tenant_id = NEW.tenant_id ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := prev;
  IF NEW.hash_version IS NOT NULL AND NEW.hash_version <> 1 AND NEW.hash_version <> 2 THEN
    RAISE EXCEPTION 'unsupported audit_log.hash_version %', NEW.hash_version;
  END IF;
  NEW.entry_hash := audit_entry_hash_for_row(
    NEW.hash_version,
    prev,
    NEW.tenant_id,
    NEW.actor_id,
    NEW.action,
    NEW.entity,
    NEW.entity_id,
    NEW.before::text,
    NEW.after::text,
    NEW.recorded_at
  );
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION audit_preimage_v2(text, uuid, uuid, text, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_preimage_v2(text, uuid, uuid, text, text, text, text, text, timestamptz) TO hrms_app;
REVOKE ALL ON FUNCTION audit_entry_hash_v2(text, uuid, uuid, text, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_entry_hash_v2(text, uuid, uuid, text, text, text, text, text, timestamptz) TO hrms_app;
REVOKE ALL ON FUNCTION audit_entry_hash_v1(text, uuid, uuid, text, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_entry_hash_v1(text, uuid, uuid, text, text, text, text, text, timestamptz) TO hrms_app;
REVOKE ALL ON FUNCTION audit_entry_hash_for_row(integer, text, uuid, uuid, text, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_entry_hash_for_row(integer, text, uuid, uuid, text, text, text, text, text, timestamptz) TO hrms_app;
REVOKE ALL ON FUNCTION audit_log_chain() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_log_chain() TO hrms_app;

RESET lock_timeout;
RESET statement_timeout;
