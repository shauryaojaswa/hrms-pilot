# ADR-010 — Biometric templates stored only on device (DPDP)

**Status:** Accepted
**Context:** DPDP Act treats biometric data as sensitive personal data; storing templates centrally increases breach risk and compliance burden.
**Decision:** Fingerprint/face templates are enrolled and matched on the biometric device only. Our database stores only punch events (timestamp, device, employee link), never templates. Device comm keys stored hashed. Aadhaar/bank/PAN in column-level encrypted fields via KMS envelope encryption, accessed through vault service with audit.
**Consequences:** No central biometric store to secure; device theft risk remains (mitigated by per-device credentials + revocation). Face-match/selfie attendance deferred until liveness + Play Integrity available.
**Alternatives considered:** Central template store (rejected: DPDP, breach blast radius).
**Revision triggers:** blue-collar selfie attendance product (requires consent + liveness + device attestation).