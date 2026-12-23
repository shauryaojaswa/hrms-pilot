# ADR-021: Run corrections are supplementary runs; salary register files are generated, not stored

Status: accepted (23 December 2026)

## Context

The multi-company brief (O10) asks for two things:

1. A salary register for a run as XLSX and PDF: after `LOCK`, a final artefact
   (company name, period label, run id and hash, "finalized by X on Y", page
   numbers, a totals row), and before lock a `DRAFT - not final` file that is
   never mistaken for it. Re-downloading a locked run's file must yield the same
   bytes, and the hash must be recorded.
2. A correction path for a locked run that turns out to be wrong: either
   `VOID` / `SUPERSEDE` with a reason and maker-checker, or supplementary runs
   only, said in an ADR. The brief explicitly allows the second answer: "either
   wire it or say in the ADR that corrections are supplementary runs only".

What already exists in the database:

- `payroll_runs` carries `status` including `LOCKED`, `PUBLISHED`, `VOIDED`,
  `SUPERSEDED`, and columns `voided_at`, `void_reason`, `voided_by`,
  `superseded_by_run_id`, `superseded_at`. They were added by earlier
  migrations (0004, 0014) for a workflow that was never built.
- `payment_obligations` are written per run when a run is computed, and the
  bank disbursement path builds batches against them. Approving and locking a
  run also touches the TDS ledger and statutory snapshots.
- `payroll_runs` has a partial unique index on active runs per period/entity.

## Decision

**Corrections are supplementary runs only (`run_kind = 'SUPPLEMENTARY'`).**
No `VOID` endpoint is exposed for a locked run in this build. The unused
`voided_*` columns are left in place (dropping columns is a CONTRACT change and
gains nothing); the code never sets them. Why:

- a locked run's money has already entered `payment_obligations` and the TDS
  ledger, and may already have produced a bank file. Flipping `status` to
  `VOIDED` without reversing every one of those records would leave the bank
  owing (or having paid) money that the payroll system says is void. Doing all
  of those reversals correctly is a design of its own, not a status update;
- a supplementary run (`run_kind = 'SUPPLEMENTARY'`, linked by period and
  computed through the existing arrears/revision machinery) ADDS the
  difference to the next payment and leaves the original run, its statements
  and its obligations immutable and explainable. The append-only money trail
  is never rewritten.

**Salary register files are rendered on demand, never stored as blobs.** The
inputs to a locked run's register are immutable (`payroll_statements`,
`payroll_lines`, `payroll_periods`, and the run's own lock metadata), and
`@hrms/tabular-export` renders byte-identical XLSX and PDF from them. Two
downloads of a locked run's register therefore have the same sha256. That hash
and the row count are written to `audit_log`
(`payroll.salary_register_exported`) on every download, which is where the
record of "which bytes did the operator actually take away" belongs.

An unlocked run's register uses the same columns and figures and carries
`DRAFT - not final` on every PDF page and in the CSV header, in the filename
(`-DRAFT`), and in the `x-hrms-run-locked: false` response header.

Column layout: a per-company mapping can be set in `tenant_settings` under
`key = 'salary_register_layout'` (`{ version, columns: [{ code, header }] }`,
where `code` is `ERN:<CODE>` or `DED:<CODE>`). Without one, the columns are the
run's earning and deduction component codes in order. Amounts are paise in the
database and numbers with two decimals in the XLSX; totals come from summing
`payroll_statements` in bigint paise, never from floats.

## Consequences

- A mistaken lock is corrected by a supplementary run, which another person
  approves through the existing maker-checker. Nobody can make a run disappear
  after money has been queued against it.
- Re-downloading a locked run's register is cheap and exact; no file storage
  and no retention policy for generated files are needed. (Employee payslips
  and uploaded documents still use the document vault.)
- The register endpoint is bounded at 2,000 employees in-process; above that
  it refuses with a message that names the limit. A worker-rendered large
  export must exist before that bound is raised.
- `salary_structures` / `structure_components` are still written by the
  salary-version flow (`structureId`). They are not dropped here; the
  effective-dated component catalogue (O5) will reference them rather than
  break existing salary versions.
