# tools/testing — the static gates

Three tools that run against the code and the history rather than against a
running system. They implement the top of the prioritised shortlist in
[`docs/OSS-TESTING-TOOLCHAIN.md`](../../docs/OSS-TESTING-TOOLCHAIN.md).

| Tool | What it protects | Command |
|---|---|---|
| [fast-check](https://github.com/dubzzz/fast-check) | the money: paise rounding, loss of pay, overtime, the PF / ESI / TDS thresholds | `npm run test:property:fastcheck` |
| [squawk](https://github.com/sbdchd/squawk) | the migrations: DDL that locks a live table | `npm run db:lint` |
| [semgrep](https://github.com/semgrep/semgrep) + [gitleaks](https://github.com/gitleaks/gitleaks) | the tenancy boundary, and the secrets | `npm run lint:tenancy`, `npm run lint:secrets` |

All three run in CI (`.github/workflows/ci.yml`): the `property-tests`,
`migrations` and `static-gates` jobs. The deploy job depends on all three, so
a gate that fails stops a release.

---

## fast-check — property tests

The payroll engine is a pure function over money, and money is bigint paise.
The old property test generated 300 fixed cases with a hand-rolled
`mulberry32` PRNG and asserted each invariant case-by-case. When an invariant
broke, the failure said *"seed 1002, index 47"*, and re-deriving the case was
manual work.

fast-check generates cases from arbitraries and **shrinks a failure to the
smallest input that still breaks the law**. The same invariants are now
properties over hundreds of cases, and two of them are asserted
unconditionally instead of only for the subset of employees that happened to
trigger them.

```
packages/payroll-engine/test/property/
  arbitraries.ts                the generators (replaces mulberry32)
  invariants.test.ts            the engine invariants, as properties
  lop-ot.property.test.ts       loss-of-pay and overtime arithmetic
  statutory.property.test.ts    the PF / ESI / TDS boundaries
  shrinking.test.ts             proof that the counterexamples DO shrink
packages/money/test/money.property.test.ts   the money itself
```

```powershell
npm run test:property:fastcheck
```

fast-check v5 has **no default export** — `import fc from 'fast-check'` is
`undefined` at run time. Use `import * as fc from 'fast-check'`. It also
dropped `fc.check()`; the counterexample is read out of the failure message
that `fc.assert()` throws.

---

## squawk — the migration linter

`db/migrations` runs against a live RDS Postgres 17 in the pilot. A plain
`CREATE INDEX` on a non-empty table takes a SHARE lock and blocks
INSERT/UPDATE/DELETE for the length of the migration; on `payroll_lines` or
`employees` that is a payroll outage, not a slow query.

The existing migrations carry a real backlog of that. **The backlog is
baselined, not rewritten**: an applied migration is immutable, and editing one
to satisfy the linter would break the checksum in `schema_migrations` and
change what the database actually contains. The gate is therefore *"no NEW
findings"*.

```
tools/testing/squawk/.squawk.toml     the configuration
tools/testing/squawk/baseline.json     the accepted backlog
tools/testing/squawk-lint.mjs          the runner
```

```powershell
npm run db:lint              # lint and gate: exits 1 on a NEW finding
npm run db:lint:baseline     # accept the current findings as the baseline
node tools/testing/squawk-lint.mjs "db/migrations/00*.sql"   # lint a subset
```

`assume_in_transaction` is deliberately left at its default (false). The
migration runner does wrap each file in a transaction, and with
`assume_in_transaction = true` squawk would stop reporting
`require-concurrent-index-creation` — which is the finding that matters most.
A non-concurrent index has to move to its own migration, outside a
transaction, and the gate says so.

---

## semgrep — the tenancy gate

The API has exactly one blessed path to the database:
`DatabaseService.withTenant()` opens a transaction on the app pool and issues
`set_config('app.tenant_id', …, true)`, and Postgres' row-level security
decides what the query can see. Two things bypass it, and both are the kind of
defect that shows up as one tenant seeing another tenant's payroll:

* `withPlatform()` — the owner pool, which ignores row-level security.
* setting `app.tenant_id` by hand — a context that was not validated as a
  uuid, not tied to the caller's identity, and (if it is session-scoped) not
  even transaction-local. A session-scoped setting outlives the transaction
  and the next request on that pooled connection inherits the previous
  request's tenant.

```
tools/testing/semgrep/tenancy.yml   the rules
tools/testing/semgrep-lint.mjs       the runner
```

```powershell
npm run lint:tenancy
```

ERROR rules are the gate: any finding exits 1. WARNING rules are reported
but do not fail the build.

Install semgrep first (`pip install semgrep==1.190.0`), or point
`SEMGREP_BIN` at the executable. The runner falls back to
`python -m semgrep`.

Two notes on the rules, both learned the hard way:

* `pattern-regex` has to sit at the **rule level** — a lone `pattern-regex`
  inside a `patterns:` list does not match — and the YAML block scalars use
  `|-`, because a regex that ends in a newline matches nothing.
* The SQL rules are scoped with `pattern-inside` a **string literal**. The
  tenant context can only be set from SQL text, and scoping to a string means
  a mention of `set_config` in a *comment* is documentation, not a call.

---

## gitleaks — the secret gate

A credential in git history is a credential forever: cloning the repository
clones the secret. This scan looks for the things that turn a payroll system
into an incident.

```
tools/testing/gitleaks/.gitleaks.toml   the configuration and the allow list
tools/testing/gitleaks/baseline.json     the findings already in the history
tools/testing/gitleaks-scan.mjs          the runner
tools/testing/install-gitleaks.mjs       installs the pinned release
```

```powershell
npm run secrets:install   # downloads the pinned gitleaks into tools/testing/.bin
npm run lint:secrets
```

Two passes: `gitleaks git` (the committed history, against the baseline) and
`gitleaks git --staged` (what is about to be committed). A new secret in
either fails the build.

### The one finding that is already in the history

The baseline is not empty, and that is worth saying out loud: on **18
December 2026** (commit `4e72eb5`) an `HRMS_IDENTIFIER_ENCRYPTION_KEY` was
committed to `.github/workflows/ci.yml` and removed again later. It cannot be
removed without rewriting every commit after it, so it is baselined rather
than deleted.

**It is not a real credential.** The value is the base64 of the ASCII string
`ciphertextifier-key-not-used-in-production` - 39 bytes, which is not even the
32-byte key the application requires. It is a self-describing placeholder
wired into a CI smoke test so the container would start. The gate caught it,
which is what the gate is for: a real key would have looked exactly the same
and been treated the same way.

This was checked against the live deployment rather than assumed - no deployed
secret in AWS Secrets Manager contains the placeholder, so nothing has to be
rotated. The check is reproducible:

```sh
aws secretsmanager list-secrets --query 'SecretList[].Name' --output text \
  | tr '\t' '\n' | grep -E 'session|database|identifier' \
  | xargs -I{} aws secretsmanager get-secret-value --secret-id {} \
      --query 'SecretString' --output text \
  | grep -c 'ciphertextifier-key-not-used-in-production'   # 0
```

The placeholder stays baselined because the point of the gate is to fail on
the NEXT secret, and the gate cannot tell a placeholder from a key. Deleting
the finding would teach it to ignore this shape.

---

## A note on baselines

Both squawk and gitleaks use a baseline, and a baseline is not a way of
making a failure go away — it is a record of what is already wrong. Both
baselines are checked in, both are visible in the lint output, and both print
how many findings they hold.
