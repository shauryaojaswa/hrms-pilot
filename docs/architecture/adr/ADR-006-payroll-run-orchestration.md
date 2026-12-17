# ADR-006 — Payroll-run orchestration on Postgres jobs + advisory locks (no workflow engine)

**Status:** Accepted (v1)
**Context:** A payroll run is a multi-step, resumable, exclusive operation. ARCHITECTURE.md ADR-07 defers Temporal. Need concurrency safety: two workers must never compute the same run; a crashed worker must resume.
**Decision:** Use `jobs` table (lease-based, `FOR UPDATE SKIP LOCKED`) plus `payroll_run_steps` checkpoints plus `pg_advisory_xact_lock` per run. Worker claims a job, acquires advisory lock, executes steps in order skipping `DONE` steps, writes outputs idempotently. Steps are pure; orchestrator is a thin runner.
**Consequences:** No external dependency; resumable; testable via chaos tests. Single-DB throughput limits (~1-2k jobs/s) acceptable for v1. Requires careful idempotency in every write.
**Alternatives considered:** Temporal (rejected for v1 ops cost; upgrade trigger runs >15 min or >50 concurrent workflows), in-process async (rejected: no crash recovery), row-level status polling (rejected: races).
**Revision triggers:** payroll run wall time >15 min; complex cross-service sagas; >50 concurrent runs. Migration is runner swap only.