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
| `query-plans.mjs` | Every hot path is an index scan, in a custom plan AND in a generic plan; the audit search discards no rows | Query shape / index coverage |
| `growth-projection.mjs` | The measured rates, the projection, and whether a partitioning or rollup trigger is already crossed | ADR-017's growth triggers |

## Results on this machine (8-core / 8 GB, shared with other sessions)

- `duplicate-device-push.mjs`: PASS — 1 punch in DB (expected 1).
- `db-timeout.mjs`: PASS — max 4009 ms vs 4000 ms client timeout, all failed cleanly, recovered to 200.
- `deploy-during-payroll.mjs`: PASS — run finished COMPUTED, 40 statements / 40 employees / obligations, killed after 25.
- `noisy-neighbour.mjs`: PASS — quiet tenant read p95 1209 ms (target < 2000 ms), 0 timeouts, 0 refusals; noisy tenant **7,337 served** previews, 0 refusals (the values in `noisy-neighbour.json`, 18 Dec 2026). The drill now also counts REFUSALS, and that changed what it measures: before, 26,922 of the noisy tenant's 26,982 requests were 429s, so the flood was being cut off by the rate limiter and the drill was measuring the limiter rather than the scheduler. The noisy tenant is now given its own high limit (a tenant's override, ADR-016) so the flood really is served - and the quiet tenant's p95 is 1,209 ms with it.
- `query-plans.mjs`: PASS — 9 hot-path plans hold; the audit search discards 0 rows (it discarded 96 before this cycle's fix). Plans and numbers: `QUERY-PLANS.md`.
- `growth-projection.mjs`: PASS — no ADR-017 trigger crossed at 200 employees x 10 tenants x 3 years; the largest projected table is `attendance_days` at **2,160,000 rows** against its 20M trigger (all four tables sum to 2,874,240 in `growth-projection.json`).

## Honest limits

- The noisy-neighbour drill could not meet its quiet-tenant p95 target on this 8 GB shared machine; the number is reported, not softened.
- The test suite is unaffected by these scripts; its current size is whatever `npx vitest run` reports (677 tests across 81 files on 21 Dec 2026 - the "3330 tests / 53 files" printed here was stale).