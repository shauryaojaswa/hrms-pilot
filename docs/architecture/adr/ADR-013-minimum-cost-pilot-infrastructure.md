# ADR-013 — Minimum-cost infrastructure until the pilot is live

- **Status:** Accepted
- **Date:** 17 December 2026
- **Context:** The platform is pre-revenue with one pilot client (~200 employees).
  The first Terraform pass sized production for a multi-AZ database, interface
  VPC endpoints and 90-day log retention, which estimates to USD 310–330
  (₹26,000–28,000) a month. The architecture document had assumed a leaner
  ₹12,000–18,000 band. Nothing is deployed yet, so the shape is still a choice
  rather than a sunk cost.
- **Decision:** Ship the pilot on the cheapest shape that still protects client
  data, and treat every saving as a deliberate, reversible setting:
  1. `db.t4g.micro`, **single-AZ** (`rds_multi_az = false`). A standby replica
     roughly doubles the database bill; one client does not need it. Point-in-time
     recovery stays on with a 7-day window.
  2. **No interface VPC endpoints** (`enable_interface_endpoints = false`). Each
     costs about USD 22 per AZ per month. ECR and Secrets Manager traffic goes
     through the single NAT gateway. The free S3 gateway endpoint stays.
  3. **The worker runs on FARGATE_SPOT**; the API stays on on-demand because it
     serves people. This is safe because a payroll run is leased with a
     heartbeat and resumes from `payroll_run_steps` (ADR-006) — an interrupted
     task is re-claimed and continues.
  4. **14-day log retention** and a 20 GiB gp3 volume with autoscaling to 100 GiB.
  5. Everything that costs nothing stays: RDS encryption with a customer KMS
     key, `force_ssl`, deletion protection, final snapshots, 30-day secret
     recovery, Cognito MFA, WAF, and audit-log hash chaining.
- **Consequences:**
  - Estimated pilot cost drops to roughly **USD 120–135 (₹10,000–11,500)** a
    month — about half of the first pass, and inside the original band.
  - A database failover or an AZ loss is now an outage, not a hiccup. For one
    client this is a deliberate availability trade, not a hidden one.
  - Spot interruptions are expected. They must be visible: the worker must
    re-claim expired leases and log every re-claim.
  - Log retention of 14 days shortens the window for investigating incidents;
    the hash-chained audit log is unaffected (it lives in Postgres).
- **Scale-up triggers** (change tfvars only, no code changes):
  | Trigger | Action |
  |---|---|
  | Pilot signed off and payment received | `rds_instance_class = db.t4g.medium`, `db_backup_retention_days = 30`, `log_retention_days = 30` |
  | A second client, or > 50 concurrent users | `enable_interface_endpoints = true` (removes NAT dependence for AWS APIs) |
  | An availability commitment (contractual SLA or a client that demands it) | `rds_multi_az = true` |
  | Payroll runs exceed 15 minutes, or queue depth > 100 | Raise `worker_max_capacity`, then revisit Temporal (ADR-006) |
  | Any need for cross-region recovery | Add an ap-south-2 read replica — still India, so DPDP residency holds |
- **Revisit when:** the pilot is live (30 days of real usage give real numbers),
  or the first AWS invoice differs from these estimates by more than 20 %.
- **Alternatives considered:** the original multi-AZ shape (deferred, cost);
  a single EC2 instead of Fargate (cheaper at this size, but it re-introduces
  the patch-and-reboot operational burden the playbook warns about, and the
  managed services are only USD ~30 more);
  Aurora Serverless v2 (pays per second of use but starts at ~USD 70 a month
  for a running instance — no cheaper than RDS micro here).
