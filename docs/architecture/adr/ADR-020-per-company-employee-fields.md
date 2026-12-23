# ADR-020: Per-company employee fields - descriptive custom fields are audited, not effective-dated

- Status: accepted
- Date: 2026-12-23
- Applies to: `employee_field_definitions`, `employees.custom_fields`, `employees.address`,
  `employees.father_name`, `employees.mobile`, `employees.employment_type`,
  `employees.pf_account_number` (migration 0077/0078)

## Context

The house rule is "effective-dated everything": salary, policy, org, roster and rule packs
are versioned because a change to them changes money, and a run must be recomputable from
what was true then. The owner's own workbooks carry columns the product had no home for -
father's name, address, mobile, PF account number, employment type - and each client company
wants its own extra fields ("outlet name", "stipend", a uniform size).

Versioning a descriptive field would mean an employee record grows a new row for every
correction of a spelling mistake, and every list, export and report would have to resolve
"as of". Nothing about "outlet name" moves money.

## Decision

- **Field definitions** (`employee_field_definitions`) are tenant configuration with the two
  levels of requiredness the brief asks for: `required_to_save` (default: name only) and
  `required_for_payroll` (default: employee code, date of joining, work location - the
  salary version and the primary bank account are checked by the pre-flight, because they
  live in their own tables). A definition can be deactivated; deactivating hides a field
  and **keeps its values**, and an export may ask for inactive fields explicitly.
- **Values** (`employees.custom_fields`, `employees.address`) are **current state, not
  history**: a write replaces the value, and the audit log records the before and the after.
  This is a deliberate exception to "effective-dated everything", because none of these
  fields moves money.
- The typed columns the owner's files need are real columns (`father_name`, `mobile`,
  `employment_type`, `pf_account_number`, `address`), not keys in a bag. `employees.personal`
  is retired into them; there must not be a second untyped bag.
- `pf_account_number` is encrypted at the application layer exactly like `uan`, and is
  returned masked.

## Consequences

- A payroll run never reads a custom field, so a run stays recomputable without them.
- A correction to a descriptive field is visible in the audit trail (before and after) but
  not as a version, and a report that says "as of last month" for these fields is not
  offered - the honest answer is "as of now".
- Anything that DOES move money (salary components, statutory flags, bank accounts, leave
  balances) stays effective-dated or append-only; this ADR does not touch them.

## Alternatives rejected

- **Effective-dated custom fields**: a version per correction, and every read path would
  have to resolve an as-of - cost without a correctness benefit.
- **Keep everything in `employees.personal`**: an untyped bag no API returns, no validation,
  no per-company requiredness.
