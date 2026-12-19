# HRMS - payroll and HR for Indian SMEs

Multi-tenant Human Resources Management System and payroll platform for Indian
small and medium businesses. It computes statutory Indian payroll (provident
fund, employees' state insurance, professional tax, tax deducted at source,
labour welfare fund, bonus and gratuity) from an employee's salary structure and
their attendance, produces per-employee payslips and the statutory exports a
filing needs, and keeps every tenant's data separated - by the signed session
at the edge and by PostgreSQL row-level security at the data.

## Public routes

- [/about](/about) - what this product is
- [/contact](/contact) - how to reach a human
- [/privacy](/privacy) - the privacy notice
- [/llms.txt](/llms.txt) - the agent guide: API conventions, money format, tenancy
- [/.well-known/ard.json](/.well-known/ard.json) - the machine-readable catalogue

## Signed-in routes

- `/dashboard` - the tenant dashboard
- `/employees` - the employee master and salary versions
- `/payroll` - payroll runs, approvals and payslips
- `/attendance` - daily presence, the input the payroll prorates against
- `/leave` - leave requests and balances
- `/self` - the employee's own payslips, leave and declarations
- `/manager` - direct reports and approvals
- `/validation` - the pre-flight check of a run
- `/reconciliation` - a bank statement against what the run says was due
- `/compliance` - what is due, when, and whether it was filed
- `/devices` - the biometric devices and their attendance feeds
- `/privacy/console` - the tenant's notices, consents and data-subject requests
- `/audit` - the hash-chained audit trail
- `/setup` - the tenant's master data
- `/admin` - tenant administration

## The API

The API lives under `/v1/` on the same hostname. Money is a decimal string of
paise. Every request is resolved to one tenant from the signed session, and the
database enforces the separation again with row-level security. Mutating calls
accept an `Idempotency-Key` header.

## For agents

Read [llms.txt](/llms.txt) first: it describes the API conventions, the money
format, the tenancy rules and the links to the documentation.
