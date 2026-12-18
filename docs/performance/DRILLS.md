# Drills — what each one proves, how to run it, what a failure means

Every drill is a Node script under `tests/load/`. It prints numbers and exits
non-zero on a violation. Drills are NOT tests (they need a running API and a
database); they are run on demand, never in `npm test`.

## Run one
```
node tests/load/<drill>.mjs
```
Environment: `DATABASE_URL` (owner role, default local Docker on :55432),
`E2E_API_BASE` (default http://localhost:3000). The API must be running.

## Run all
```
.\tests\load\run-all.ps1
```
Sequential only — running two load scenarios at once invalidates them.

## The drills

| Drill | What it proves | Invariant broken on failure |
|---|---|---|
| `worker-drill.mjs` | A worker killed mid-month is reclaimed after lease expiry and finishes the month | One statement / one line set / one obligation per employee |
| `worker-fairness.mjs` | Three tenants queued at once interleave; no tenant runs its whole month first | Per-tenant fairness (no starvation) |
| `reconciliation-rehearsal.mjs` | The parallel-run loop finds, classifies and signs a seeded difference; zero unexplained across two cycles | Reconciliation integrity (paise, to the paisa) |
| `pilot-run.mjs` | 200 employees end to end (import, accounts, run, approve, lock, bank file) with traceable money | Vertical-slice gate |
| `duplicate-device-push.mjs` | The same punch delivered twice creates one punch | `attendance_punches` dedup on (tenant, employee, device_punch_id) |
| `db-timeout.mjs` | When the DB stalls, requests fail cleanly (no hang, no partial write) and the API recovers | Clean failure + no partial money movement |
| `deploy-during-payroll.mjs` | Restarting the API mid-run still yields one statement/line/obligation set per employee | Run resumption across a deploy |
| `noisy-neighbour.mjs` | Under a flooding tenant, the quiet tenant's read p95 is measured separately | Noisy neighbour isolation |

## Results on this machine (8-core / 8 GB, shared with other sessions)

- `duplicate-device-push.mjs`: PASS — 1 punch in DB (expected 1).
- `db-timeout.mjs`: PASS — max 4009 ms vs 4000 ms client timeout, all failed cleanly, recovered to 200.
- `deploy-during-payroll.mjs`: PASS — run finished COMPUTED, 40 statements / 40 employees / obligations, killed after 25.
- `noisy-neighbour.mjs`: FAIL on this machine — quiet tenant read p95 4406 ms (> 2000 ms target), 0 timeouts; noisy tenant preview p95 1952 ms. Numbers above. This is a real degradation, not a test artefact: see LOAD-TEST-REPORT.md.

## Honest limits

- The noisy-neighbour drill could not meet its quiet-tenant p95 target on this 8 GB shared machine; the number is reported, not softened.
- `npm test` stays green (3330 tests / 53 files) and is unaffected by these scripts.