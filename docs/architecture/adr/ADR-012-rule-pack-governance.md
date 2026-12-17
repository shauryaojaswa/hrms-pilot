# ADR-012 — Rule-pack governance: platform vs tenant, maker-checker, effective dating, rollback

**Status:** Accepted
**Context:** Statutory rules change frequently; must be data not code; tenant overrides possible but rare; auditability required.
**Decision:** `rule_packs` supports `tenant_id NULL` (platform, written via owner role) and tenant-specific rows. Status DRAFT/PUBLISHED/RETIRED. Publish requires maker-checker (publisher ≠ approver). Effective dating via `effective_from`/`effective_to`. Tenant packs replace platform packs with same key (code+state+local_body). Rollback = publish a correcting pack with new version/effective date; never edit or delete a published pack. Rule-pack `notes` carry legal citations.
**Consequences:** Legislative change ships as data publish, not code release. Full audit trail. Rollback is forward-only.
**Alternatives considered:** Code-based rules (rejected: redeploy for law changes), tenant forking packs (rejected: governance nightmare).
**Revision triggers:** tenant-authored packs needing approval chains beyond maker-checker.