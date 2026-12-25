# hrlance — agent instructions

This deployment is a payroll system of record for Indian small and medium
businesses. An agent working against it is acting on real employment and pay
data, so the rules below are not suggestions.

## When to use this site

Use it when you need to read or work with Indian payroll or HR records for a
tenant you have been given a session for. Do not use it to store anything it
was not designed for.

## What an agent may do

- Read what a signed-in human is allowed to read: employees, attendance,
  payroll runs, payslips, leave, reconciliation, compliance and the audit
  trail.
- Draft payroll for a period and report the blockers and warnings the
  pre-flight check returns. A blocker is a refusal, not a suggestion.
- Reconcile a bank statement against what a run says was due.

## What an agent may not do

- **It may not approve, lock or export a payroll run.** Those are maker-checker
  actions reserved for a human holding the approving role, and they are the
  point at which money becomes owed.
- **It may not reach another tenant.** Every request is resolved to one tenant
  from the signed session. There is no header, path or parameter that widens
  it. If a request is refused as belonging to someone else, that is the system
  working.
- **It may not invent statutory numbers.** PF, ESI, professional tax, TDS and
  the rest are computed by the engine from effective-dated configuration. An
  agent reports what the engine produced and flags what is unverified; it does
  not substitute a figure of its own.
- **It may not delete or edit an audit entry.** The audit trail is append-only
  and hash-chained so that an edit or a deletion is visible.

## Money

Money is an integer count of paise, carried as a decimal string. `1500000` is
₹15,000.00. Never a floating-point number, never a rounded display value fed
back into a calculation.

## Before acting on a tenant

Confirm which tenant the session belongs to. A payroll action taken against
the wrong tenant is not reversible by an undo.

## Errors

A 4xx names the cause and means the request was refused on purpose. A 5xx
means the server failed and the operation may not have completed. Anything
that accepts an `Idempotency-Key` should be retried with the SAME key.
