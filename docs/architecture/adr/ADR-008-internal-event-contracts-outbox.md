# ADR-008 — Internal event contracts via transactional outbox

**Status:** Accepted
**Context:** Modules must communicate without dual-writes or direct table access (ADR-01). Need reliable event delivery with at-least-once semantics.
**Decision:** Domain events written to `outbox` in same transaction as state change; relay delivers to subscribers + webhooks. Common envelope with event_id, event_type, schema_version, occurred_at, tenant_id, aggregate_type, aggregate_id, trace_id, causation_id, payload. Additive compatibility within a major version; idempotent consumers.
**Consequences:** Eventual consistency; consumers must handle duplicates and ordering. Outbox table is tenant-scoped with RLS.
**Alternatives considered:** In-process events only (rejected: no external consumers/webhooks), Kafka (deferred per ADR-08).
**Revision triggers:** throughput >1-2k events/s or independent consumer SLAs → SQS then Kafka.