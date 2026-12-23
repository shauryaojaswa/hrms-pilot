# hrms — multi-tenant Indian payroll (HRMS)

A payroll system for small and mid-size Indian companies: one deterministic salary engine,
statutory rules verified against primary sources, and row-level security that makes a
cross-tenant data leak structurally impossible.

**Status:** the product is feature-complete against the API contract and the web application.
The engine, the database and the API are proven end to end; what remains before a client pays
money is a parallel run against their existing payroll and validation of the statutory file
formats against the live portals.

---

## What it does

- **Employees** — add them by hand or bulk-import greytHR / Keka / Excel exports; salary
  structures are versioned (a change closes the previous version rather than rewriting history);
  bank details need a second person to approve them.
- **Attendance** — monthly entry, CSV import, punches, and a period lock before payroll.
- **Payroll** — preview before you commit, then an immutable run: frozen inputs, money lines,
  statements and a hash. Any line can be expanded to show the rule, formula and rule-pack
  version that produced it.
- **Statutory** — PF (EPF/EPS/EDLI), ESI, professional tax per state, labour welfare fund per
  state, TDS under the Income-tax Act 2025, gratuity and statutory bonus.
- **Outputs** — payslips (print-ready HTML), bank files (HDFC/SBI/ICICI/AXIS), and statutory
  feeds (ECR, ESI, PT, LWF, the TDS statement, employee register).
- **Multi-tenant** — every table carries a tenant and every query runs inside a transaction with
  `app.tenant_id` set; Postgres refuses to show one tenant another's rows.

## Run it locally

Requirements: Node 22+, Docker Desktop (Postgres 17 in a container).

```powershell
npm install
npm run db:up        # Postgres 17 on localhost:55432
npm run db:migrate   # 12 migrations
npm run db:verify    # 85 tenant-isolation checks against the live database
npm run db:seed:demo # a demo company: 5 employees, salary versions, a month of attendance
```

Then two terminals:

```powershell
npm run start -w @hrms/api     # API on :3000
npm run dev -w @hrms/web       # web app on :3001
```

Open <http://localhost:3001/login> and sign in with the tenant and user ids printed by the seed
script (dev mode; production uses Cognito).

## Checks

```powershell
npm test              # 3,100+ tests: engine invariants, state rules, API, worker, integration
npm run typecheck     # API, worker, packages
npm run typecheck:web # web app
npm run build         # container image (--build-arg APP=api|worker)
```

The interesting ones are `packages/payroll-engine/test/property` (generated cases asserting the
money always ties out) and `apps/api/test/api.flow.test.ts` (the whole month end over HTTP
against a real database).

## How it is put together

| Piece | Where |
|---|---|
| Salary engine (pure, deterministic) | `packages/payroll-engine` |
| Money (bigint paise, named rounding) | `packages/money` |
| Attendance → payroll bridge | `packages/attendance-sheet` |
| Run persistence, snapshots, rule packs | `packages/payroll-runner` |
| Payslip rendering | `packages/payslip` |
| Tax certificate (Form 16 / 130) HTML + PDF | `packages/form16` |
| Incumbent exports in | `packages/importers` |
| API (NestJS) | `apps/api` |
| Web app (Next.js) | `apps/web` |
| Worker (leased, resumable jobs) | `apps/worker` |
| Database schema (RLS from migration 1) | `db/migrations` |
| AWS infrastructure (ap-south-1) | `infra/terraform` |
| Verified statutory rules | `docs/ALGORITHMS.md` |
| System design and event contracts | `docs/architecture/` |
| Delivery plan | `docs/DELIVERY-PLAN.md` |

## Deploying

`infra/terraform` holds the AWS footprint (VPC, RDS Postgres 17, ECS api + worker, PgBouncer,
ALB + WAF, S3 + KMS, Cognito, Secrets Manager) for `ap-south-1`. It is written to the
**minimum-cost pilot shape** — single-AZ micro database, no paid interface endpoints, worker on
Spot — with the scale-up triggers in `docs/architecture/adr/ADR-013-minimum-cost-pilot-infrastructure.md`.

You need an AWS account with credentials on this machine (`aws configure`, or
`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in the environment) before `terraform apply` can
run. Nothing here needs credentials to build or test.

## Honest gaps

- The statutory and bank **file formats are implemented from documentation, not from a portal
  login**. ECR follows the published `#~#` layout; ESI and the TDS statement need the real
  `.xls`/FVU templates; the bank layouts need each bank's bulk-upload template. The TDS
  statement names the form and the section of the run's own tax year (Form 24Q / section 192
  for FY 2025-26 and earlier, Form 138 / section 392(1) of the Income-tax Act 2025 from
  FY 2026-27), but it is still a data feed and not a fileable return. See
  `docs/compliance/FILE-FORMAT-VALIDATION.md` for exactly what must be obtained.
- Seven states have **no** professional-tax or welfare-fund rules encoded (Meghalaya, Sikkim,
  Manipur, Puducherry, Jharkhand, Tamil Nadu outside Chennai, Kerala's welfare fund). Payroll for
  an employee there fails loudly rather than guessing.
- The engine follows the statute for the ESI wage base while the ESIC portal still reads gross;
  that difference is flagged for the SME.
