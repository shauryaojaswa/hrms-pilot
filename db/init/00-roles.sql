-- Local development bootstrap (runs once on an empty Docker volume).
-- Production: provision the app role with real credentials in Secrets Manager;
-- migrations create the same role as NOLOGIN if it does not exist.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hrms_app') THEN
    CREATE ROLE hrms_app LOGIN PASSWORD 'hrms_app_dev_only'
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
