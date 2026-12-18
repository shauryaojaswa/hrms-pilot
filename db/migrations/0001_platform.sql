-- 0001_platform.sql
-- Tenancy, identity, governance primitives.
--
-- Rules enforced here, not in application code:
--   * every tenant-scoped table carries tenant_id and has ENABLE + FORCE ROW LEVEL SECURITY
--   * the policy predicate is app_current_tenant() = NULLIF(current_setting('app.tenant_id', true), '')::uuid
--     — unset context means ZERO rows (deny by default), never "all rows"
--   * every index leads with tenant_id
--   * append-only tables reject UPDATE and DELETE at trigger level
--   * audit_log is hash-chained per tenant (advisory lock serialises appends)

-- The app role has no login in production migrations; the local Docker init script
-- creates it WITH LOGIN and a dev password before this migration runs.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hrms_app') THEN
    CREATE ROLE hrms_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

-- ───────────────────────── helper functions ─────────────────────────

CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

-- ───────────────────────── tenants ─────────────────────────

CREATE TABLE tenants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL CHECK (length(trim(name)) > 0),
  status            text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'CLOSED')),
  plan              text NOT NULL DEFAULT 'STANDARD',
  region            text NOT NULL DEFAULT 'ap-south-1' CHECK (region = 'ap-south-1'),
  statutory_config  jsonb NOT NULL DEFAULT '{}'::jsonb,
  payroll_calendar  jsonb NOT NULL DEFAULT '{}'::jsonb,
  feature_flags     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenants_updated_at BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

-- Tenant provisioning is the one operation with no tenant context yet.
CREATE OR REPLACE FUNCTION provision_tenant(
  p_name text,
  p_statutory jsonb DEFAULT '{}'::jsonb,
  p_calendar jsonb DEFAULT '{}'::jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE new_id uuid;
BEGIN
  IF coalesce(trim(p_name), '') = '' THEN
    RAISE EXCEPTION 'tenant name is required';
  END IF;
  INSERT INTO tenants (name, statutory_config, payroll_calendar)
  VALUES (trim(p_name), p_statutory, p_calendar)
  RETURNING id INTO new_id;
  RETURN new_id;
END $$;
REVOKE ALL ON FUNCTION provision_tenant(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION provision_tenant(text, jsonb, jsonb) TO hrms_app;

-- ───────────────────────── identity & access ─────────────────────────

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  email       text,
  phone       text,
  full_name   text NOT NULL,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('INVITED', 'ACTIVE', 'DISABLED')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE UNIQUE INDEX users_email_uq ON users (tenant_id, lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_phone_uq ON users (tenant_id, phone) WHERE phone IS NOT NULL;
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
-- Lets child tables carry a tenant-safe composite FK: (tenant_id, user_id) -> users(tenant_id, id).
ALTER TABLE users ADD CONSTRAINT users_tenant_id_uq UNIQUE (tenant_id, id);

CREATE TABLE memberships (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL,
  employee_id uuid,
  roles       text[] NOT NULL DEFAULT '{}',
  scopes      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);

-- ───────────────────────── settings, maker-checker, idempotency ─────────────────────────

CREATE TABLE tenant_settings (
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  key              text NOT NULL,
  value            jsonb NOT NULL,
  valid_from       date NOT NULL,
  valid_to         date,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  recorded_until   timestamptz,
  created_by       uuid,
  PRIMARY KEY (tenant_id, key, valid_from, recorded_at),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

CREATE TABLE maker_checker_requests (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  action        text NOT NULL,
  payload       jsonb NOT NULL,
  requested_by  uuid NOT NULL,
  approved_by   uuid,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (approved_by IS NULL OR approved_by <> requested_by)
);
CREATE INDEX maker_checker_pending_idx ON maker_checker_requests (tenant_id, status, created_at);

-- The idempotency keys are NOT created here: migration 0045 owns that table,
-- with the shape the code actually uses (the response status and body, kept
-- apart). It used to be created here as well, which meant a FRESH database
-- - a new deployment, a new environment, a rebuild - failed at 0045 with
-- "relation idempotency_keys already exists" and every migration after it
-- (the rate limits, the manager scope) never ran. The databases that had
-- been migrated before 0045 existed were fine, which is why only a fresh
-- install broke. The table is created once, by its own migration.

-- ───────────────────────── audit log (append-only, hash-chained) ─────────────────────────

CREATE TABLE audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  actor_id      uuid,
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_id     text,
  before        jsonb,
  after         jsonb,
  request_id    text,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  prev_hash     text,
  entry_hash    text
);
CREATE INDEX audit_log_tenant_idx ON audit_log (tenant_id, id DESC);

CREATE OR REPLACE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE prev text;
BEGIN
  -- Serialise appends per tenant so the chain cannot fork.
  PERFORM pg_advisory_xact_lock(hashtext('audit_log'), hashtext(NEW.tenant_id::text));
  SELECT entry_hash INTO prev FROM audit_log WHERE tenant_id = NEW.tenant_id ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := prev;
  NEW.entry_hash := encode(sha256(convert_to(
    coalesce(prev, '') || '|' || NEW.tenant_id::text || '|' || coalesce(NEW.actor_id::text, '') || '|' ||
    NEW.action || '|' || NEW.entity || '|' || coalesce(NEW.entity_id, '') || '|' ||
    coalesce(NEW.before::text, '') || '|' || coalesce(NEW.after::text, '') || '|' || NEW.recorded_at::text,
    'UTF8')), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER audit_log_chain_bi BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_chain();
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ───────────────────────── outbox & jobs ─────────────────────────

CREATE TABLE outbox (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  topic         text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  delivered_at  timestamptz,
  attempts      int NOT NULL DEFAULT 0
);
CREATE INDEX outbox_undelivered_idx ON outbox (tenant_id, created_at) WHERE delivered_at IS NULL;

CREATE TABLE jobs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  queue         text NOT NULL,
  payload       jsonb NOT NULL,
  run_at        timestamptz NOT NULL DEFAULT now(),
  lease_until   timestamptz,
  attempts      int NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LEASED', 'DONE', 'FAILED')),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_claim_idx ON jobs (tenant_id, queue, run_at) WHERE status = 'PENDING';
CREATE TRIGGER jobs_updated_at BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ───────────────────────── row-level security ─────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'memberships', 'tenant_settings', 'maker_checker_requests',
    'audit_log', 'outbox', 'jobs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())',
      t
    );
  END LOOP;
END $$;

-- ───────────────────────── privileges ─────────────────────────

GRANT USAGE ON SCHEMA public TO hrms_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hrms_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hrms_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hrms_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO hrms_app;

-- Append-only tables: no UPDATE/DELETE privilege either (trigger is the second line).
REVOKE UPDATE, DELETE ON audit_log FROM hrms_app;
-- Tenants are created only through provision_tenant(); the app may read and update its own row.
REVOKE INSERT, DELETE ON tenants FROM hrms_app;
-- The migration bookkeeping table (created by db/scripts/migrate.mjs) is off-limits to the app.
DO $$
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE schema_migrations FROM hrms_app;
  END IF;
END $$;
