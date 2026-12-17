# ADR-009 — Attendance ingestion idempotency and device trust

**Status:** Accepted
**Context:** Biometric devices retry; network is unreliable; duplicate punches must not double-count. Device identity must be verified.
**Decision:** Dedup key `(tenant_id, employee_id, device_punch_id)` unique index on `attendance_punches`. Gateway validates device serial + comm-key hash. Replays return success with counts. Manual punches use `Idempotency-Key` as `device_punch_id`. Clock skew/impossible-travel flagged but stored; anomalies surface at day compute. At-least-once delivery, exactly-once effect.
**Consequences:** Devices can safely retry. Rejects logged for audit. No lost punches.
**Alternatives considered:** Server-side dedup by time window (rejected: false positives on legitimate re-punches).
**Revision triggers:** face-match/selfie attendance (new trust model).