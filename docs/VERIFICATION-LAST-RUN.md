# Verification run - 2026-12-21

Produced by `node tools/verify-all.mjs`. Every number here is what the command printed;
nothing in this file is a remembered or restated figure.

| Gate | Result | Counts |
|---|---|---|
| typecheck (api, worker, packages) | PASS |  |
| typecheck (web) | PASS |  |
| typecheck (e2e) | PASS |  |
| test suite | PASS | 95 files, 812 tests passed |
| property tests (fast-check) | PASS | 5 files, 48 tests passed |
| golden tests (payroll output) | PASS | 1 files, 21 tests passed |
| tenant isolation proof | PASS | 170 checks, 0 failures |
| migration lint (squawk) | PASS | 234 known, 0 new |
| static analysis (semgrep) | PASS | 0 error, 1 warning |
| secret scanning (gitleaks) | PASS | 0 history, 0 staged |
