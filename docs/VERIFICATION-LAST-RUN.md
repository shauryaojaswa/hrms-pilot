# Verification run - 2026-12-21

Produced by `node tools/verify-all.mjs`. Every number here is what the command printed;
nothing in this file is a remembered or restated figure.

| Gate | Result | Counts |
|---|---|---|
| typecheck (api, worker, packages) | PASS |  |
| typecheck (web) | PASS |  |
| typecheck (e2e) | PASS |  |
| test suite | PASS | 110 files, 955 tests passed |
| property tests (fast-check) | PASS | 5 files, 48 tests passed |
| golden tests (payroll output) | PASS | 1 files, 21 tests passed |
| tenant isolation proof | PASS | 224 checks, 0 failures |
| migration lint (squawk) | PASS | 236 known, 0 new |
| static analysis (semgrep) | PASS | 0 error, 2 warning |
| secret scanning (gitleaks) | PASS | 0 history, 0 staged |
| browser journeys | PASS |  |
| deployed checks | FAIL | 39/40 passed |
| agent readiness (agentrail) | PASS | 59/100 (C) |
