# ADR-022: Payroll period identity is `period_key` (`start/end`), and payroll cycles are effective-dated

- Status: Accepted (Phase O7 Model A, 24 Dec 2026)
- Supersedes / relates to: period identity in `0004_payroll.sql` (`UNIQUE (tenant_id, year, month)`), `payroll-calendar.ts` (`tenants.payroll_calendar`)

## Context

A company pays on its own payroll cycle (`CALENDAR_MONTH` or `ANCHOR_DAY n`), and a change of cycle
produces a transition period. Two windows can start in the same calendar month:

- a transition window, e.g. `2026-11-01..2026-11-20`, after moving from calendar month to anchor 21; and
- the new cycle's first window, `2026-11-21..2026-12-20`.

Both start in November 2026. Keying periods by `(tenant_id, year, month)` therefore either matches the
wrong period or rewrites the frame a computed run was paid on. Earlier defect 6.3 (`DO UPDATE` rewriting
`start_date`) was narrowed to `ON CONFLICT (tenant_id, year, month) DO NOTHING` + a `409` refusal for any
second range in the month — which stopped overwrites but still cannot distinguish two legitimate windows
whose starts fall in one calendar month by `(year, month)` alone.

## Decision

1. **A period's identity is `period_key = "<start_date YYYY-MM-DD>/<end_date YYYY-MM-DD>"`**, unique per
   tenant (`UNIQUE (tenant_id, period_key)` via a `CREATE UNIQUE INDEX CONCURRENTLY` outside the migration
   transaction, migration `0088`). `payroll_periods` also gains `label`, `cycle_id` (tenant-safe composite FK
   `NOT VALID` to `payroll_cycles (tenant_id, id)`) and backfilled `period_key` in `0087`.
2. **A stored period row's dates are immutable.** Lookups by `(tenant_id, period_key)` return the existing
   row without touching `start_date` or `end_date`. Both writers of `payroll_periods` — the API
   (`PayrollService.resolvePeriod`) and the background worker (`apps/worker/src/main.ts`) — follow this
   rule. `ON CONFLICT (tenant_id, period_key) DO NOTHING` is used for inserts, never `DO UPDATE`.
3. **Expand/contract on `UNIQUE (tenant_id, year, month)`.** The legacy constraint is NOT dropped in `0087` or
   `0088`. Dropping a uniqueness constraint on a live table is a CONTRACT change and belongs in a later
   migration, after no code path reads `(tenant_id, year, month)` for identity. Until that later contract
   migration lands, a request whose `(year, month)` collides with a *different* `period_key` is refused
   loudly (4xx naming the legacy constraint) rather than silently rewriting or silently reusing the other
   period's dates. (For example, the `2026-11-21/2026-12-20` window above shares start month November 2026
   with the transition window and must wait for the contract migration before both can be stored.)
   **Completed in `0091` (24 Dec 2026):** `0091_payroll_period_key_contract.sql` backfilled any remaining
   null `period_key` by the exact `start/end` formula, asserted `period_key` non-null and the unique index
   `payroll_periods_tenant_period_key_uq` valid, dropped `payroll_periods_tenant_id_year_month_key`, and
   ran `VALIDATE CONSTRAINT payroll_periods_cycle_fk`. The month-holder branches in `PayrollService.resolvePeriod`,
   `PayrollCyclesService.generatePeriods` and `apps/worker/src/main.ts` are removed (a null-key legacy row is
   adopted only when its exact start and end dates match), so both `2026-11-01/2026-11-20` and
   `2026-11-21/2026-12-20` now store side by side.
4. **`payroll_cycles` is tenant-scoped and effective-dated** (`cycle_kind`, `anchor_day`, `pay_day`,
   `attendance_cutoff_day`, `payroll_start_date`, `effective_from`, `effective_to`), with RLS enabled and
   forced, `PRIMARY KEY (tenant_id, id)`, `GRANT SELECT, INSERT, UPDATE` and **no `DELETE`**: a change is a
   new row with a new `id` that closes the prior row at `effective_from - 1 day` (when strictly later than the
   prior `effective_from`). Backdated or overlapping rewrites are refused. Tenants without rows in
   `payroll_cycles` read a synthesized fallback from `tenants.payroll_calendar` so existing companies behave
   identically until they save a cycle here.
5. **Periods are generated from the effective-dated cycles**, never before `payroll_start_date`:
   - a company starting mid-month gets a short first period `[payroll_start_date, first_cycle_end]`;
   - a cycle change at `D` cuts a transition period ending `D - 1` and starts the new cycle's first window on
     `D`, with no gap day and no overlap; and
   - each window carries a `label` describing its range and whether it is a transition.
6. **Short-period proration is an explicit company policy `periodCredit`.** When enabled in `tenant_settings`
   `payroll_policy` (default off so existing tenants' golden vectors do not move), short periods apply
   `min(1, daysInPeriod / divisor)` as documented in the engine's factor/trace, so a 19-day transition period
   is not silently treated as a full paid month. The policy in force is frozen into the run's snapshot/policy
   input at compute time, so later policy edits never change a past run's trace.

## Consequences

- Operators can see and pick periods by their range/label/key rather than only `YYYY-MM`.
- Transition windows and short first windows have stable identity from preview through lock and export.
- Full coexistence of two periods starting in the same month requires the follow-up CONTRACT migration
  dropping `(tenant_id, year, month)`; expand-first sequencing keeps live RDS migrations safe and reversible.
