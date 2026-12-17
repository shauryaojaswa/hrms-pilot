# ADR-011 — PDF and export generation worker-side, idempotent, artefact-keyed

**Status:** Accepted
**Context:** PDF rendering is CPU-heavy (Chromium); must not block API. Artifacts need stable S3 keys and regeneration safety.
**Decision:** Worker renders payslips/Form16/statutory exports/bank files from versioned HTML/CSS templates via Playwright/Chromium; stores in S3 SSE-KMS; metadata in `payroll_statement_artifacts` / `statutory_exports`. Generation is idempotent: skip if artifact key present and content hash matches; otherwise regenerate and overwrite. Presigned URLs for download.
**Consequences:** API stays light; worker fleet scales independently. Template version stamped into artifact metadata for reproducibility.
**Alternatives considered:** API-side rendering (rejected: blocks request, no retry), client-side (rejected: inconsistent).
**Revision triggers:** template count or render time demands dedicated render service.