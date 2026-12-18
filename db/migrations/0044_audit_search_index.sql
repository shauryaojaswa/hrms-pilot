-- 0044_audit_search_index.sql
-- Searchable audit-trail viewer (Top 2): index-only migration.
-- audit_log is append-only and hash-chained; we add ONLY the two missing
-- indexes. No new table, no column change, no grant change.

CREATE INDEX IF NOT EXISTS audit_log_tenant_recorded_at_idx
  ON audit_log (tenant_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS audit_log_tenant_entity_idx
  ON audit_log (tenant_id, entity, entity_id);
