-- 0046_rate_limits.sql
-- Shared, Postgres-backed rate-limit counters. One row per (bucket, key, window).
-- Used by the API rate-limit middleware. Shared across all API instances, so
-- two tasks behind a load balancer see the same counters.

CREATE TABLE rate_limit_buckets (
  tenant_id    uuid REFERENCES tenants(id),
  bucket       text NOT NULL,
  key          text NOT NULL,
  window_start timestamptz NOT NULL,
  count        int NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, key, window_start)
);

CREATE INDEX rate_limit_buckets_window_idx ON rate_limit_buckets (window_start);

ALTER TABLE rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_buckets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rate_limit_buckets
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant())
  WITH CHECK (tenant_id IS NULL OR tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO hrms_app;