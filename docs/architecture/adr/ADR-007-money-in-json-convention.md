# ADR-007 — Money in JSON as decimal strings of paise

**Status:** Accepted
**Context:** JS number cannot exactly represent paise at scale; floats in payroll = lawsuits. DB stores bigint paise (ADR-03). API must serialize without precision loss.
**Decision:** Every monetary value in JSON is a string matching `^-?[0-9]+$` representing integer paise. `toJsonSafe` converts bigint→string. Rates/percentages are strings too. Clients parse with BigInt. Never use JSON numbers for money.
**Consequences:** Slightly heavier payloads; clients must parse. Schema validation enforces pattern. Prevents silent float coercion.
**Alternatives considered:** Numbers (rejected: precision), decimal strings of rupees (rejected: ambiguity in paise vs rupees and rounding).
**Revision triggers:** none planned; would require full client migration.