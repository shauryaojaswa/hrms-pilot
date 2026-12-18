# HRMS infrastructure (Terraform, AWS ap-south-1)

Everything here is one root module applied once per environment (`dev`, `staging`, `prod`)
with a per-environment `.tfvars` file. There are no modules and no other cloud: all data,
including S3 objects and RDS storage, stays in `ap-south-1` (Mumbai) for DPDP residency.

## What gets created

| Area | Resources |
|---|---|
| Network | VPC, 2 AZs, public/private/database subnets, 1 NAT gateway, S3 gateway endpoint, interface endpoints for ECR (api + dkr) and Secrets Manager |
| Database | RDS PostgreSQL 17, KMS-encrypted, parameter group (`rds.force_ssl`, slow-query log, PgBouncer-safe timeouts), Single-AZ in dev, Multi-AZ + 30-day PITR + deletion protection in prod |
| Pooling | PgBouncer as a Fargate task in the private subnets, `pool_mode = transaction`, internal port 6432 only, registered in Cloud Map |
| Compute | ECS Fargate cluster (Container Insights), `api`, `worker` and `web` (Next.js) services; `api`/`worker` from one ECR image, `web` from its own ECR repo; CPU target tracking (never scale to zero) |
| Edge | Internet-facing ALB, ACM cert from tfvars, HTTP→HTTPS redirect, `/health/ready` target checks, WAF (AWS common rule set + per-IP rate limit) |
| Storage | Private S3 bucket, SSE-KMS customer key, versioning, public access blocked, lifecycle to IA/Glacier IR, CORS for the SPA origin only |
| Identity | Cognito user pool (email login, TOTP optional in prod), hosted domain, public SPA client (no secret, PKCE). No identity pool |
| Secrets | Two Secrets Manager secrets (pooled URL, direct URL + master creds) and an execution role allowed to read exactly those two |
| Ops | Log groups (30/90 days), SNS alerts, alarms (ECS CPU, RDS CPU/storage, ALB 5xx, unhealthy targets), CloudWatch dashboard |

## Layout

```
infra/terraform/
  versions.tf   providers.tf   variables.tf   main.tf
  vpc.tf        rds.tf        ecs.tf         alb.tf
  s3.tf         iam.tf        cognito.tf     secrets.tf   outputs.tf
  terraform.tfvars.example
  envs/{dev,staging,prod}.tfvars.example
```

Terraform state is local by default. For anything beyond a laptop, configure an S3 backend
in `versions.tf` (a versioned, KMS-encrypted bucket in `ap-south-1`, created once out of band)
and a DynamoDB lock table, or use Terraform Cloud.

## The deploy, step by step

**[infra/DEPLOY.md](DEPLOY.md)** is the runbook: credentials, the remote state, the
certificate, the plan, the application role, the first image, and the two
proofs (the isolation check and the restore drill) that must pass before the
stack is trusted.

## Prerequisites

- Terraform >= 1.5 (or OpenTofu), AWS CLI v2 configured with credentials for the target account.
- An ACM certificate for `domain_name` in `ap-south-1` (see manual steps).
- Docker (or any builder) to push the first API image to ECR.

## Plan and apply per environment

On Windows PowerShell (same commands in bash):

```powershell
cd infra/terraform
Copy-Item envs/dev.tfvars.example envs/dev.tfvars   # edit the values
terraform init -backend-config=backend.hcl
terraform fmt -recursive
terraform validate
terraform plan  -var-file=envs/dev.tfvars -out=dev.tfplan
terraform apply dev.tfplan
```

Repeat with `envs/staging.tfvars` and `envs/prod.tfvars`. `environment = "prod"` is what turns
on Multi-AZ, PITR (30 days), deletion protection, TOTP MFA and 90-day log retention.

Useful outputs: `terraform output` gives the ALB DNS name, RDS endpoint, ECR URL, Cognito pool
and client ids, bucket name and both secret ARNs.

## The remote state (do this once, before the first apply)

The state of this stack is the record of what exists: the RDS instance, the KMS keys, the Secrets
Manager secrets, the Cognito pool. It is the one file you must not lose, and it must not be
edited by two applies at once.

`infra/terraform/backend.tf` declares `backend "s3" {}` on purpose: without it, `terraform init`
in this directory quietly succeeds with a **local** state file, and a local state file for a
stack holding a database and payroll secrets is one lost laptop away from losing the record.

The backend cannot be created by Terraform - it is where Terraform keeps its own state - so it is
created once, out of band:

```powershell
# Windows
.\infra\scripts\bootstrap-backend.ps1 -Environment prod
```

```bash
# Linux, macOS, CI
AWS_REGION=ap-south-1 PROJECT=hrms ENVIRONMENT=prod ./infra/scripts/bootstrap-backend.sh
```

That creates a versioned, encrypted, public-access-blocked S3 bucket and a DynamoDB lock table,
and writes `infra/terraform/backend.hcl` (which is **not** committed: it names a bucket that
exists only in this AWS account). Then every apply uses:

```powershell
cd infra/terraform
terraform init -backend-config=backend.hcl
```

The script is idempotent - running it twice changes nothing.

## The deploy role: infrastructure is not changed by a push

Two roles, on purpose:

| Role | Can do | Assumed by |
|---|---|---|
| `github-deploy` | push an image to ECR | any push to `main` |
| `github-deploy-infra` | create/change the VPC, the database, the keys, the secrets | only a job in the `production` GitHub **Environment** |

If one role did both, "can push to main" would silently become "can replace the production
database". The infra role's trust policy is scoped to the environment claim, so it can only be
assumed from a job running in an environment that has a **required reviewer** - that reviewer is
the approval gate. Its policy allows the services this stack manages and denies the paths to
privilege escalation (no users, no access keys, no IAM outside this project's tags, no tampering
with the state bucket).

`.github/workflows/deploy-infra.yml` runs `terraform plan` on every push that touches `infra/**`
and writes the plan as an artifact; the apply only happens from a manual dispatch into the gated
environment, and it re-plans before applying rather than reusing a stale plan.

Repository configuration it expects:

| Name | Kind | Meaning |
|---|---|---|
| `AWS_DEPLOY_INFRA_ROLE_ARN` | variable | the ARN of `github-deploy-infra` |
| `TFSTATE_BUCKET` | variable | the state bucket name |
| `TFSTATE_KEY` | variable | the state key, e.g. `hrms/prod/terraform.tfstate` |
| `TFSTATE_LOCK_TABLE` | variable | the lock table name |
| `TFVARS_PROD_B64` | secret | the `envs/prod.tfvars` file, base64 |

## Bootstrap order for a brand-new environment

1. `terraform apply` (first time). ECS services will start but the API task cannot run until
   an image exists in ECR; that is expected.
2. Push the API image:
   ```powershell
   $repo = terraform output -raw ecr_repository_url
   aws ecr get-login-password --region ap-south-1 | docker login --username AWS --password-stdin ($repo.Split('/')[0])
   docker build -t "${repo}:v1" .
   docker push "${repo}:v1"
   ```
   The tag must equal `image_tag` in the tfvars (immutable tags: pushing `v1` twice fails).
3. Create the application role once (the password is generated by Terraform and stored in the
   `database-url` secret):
   ```powershell
   $direct = (aws secretsmanager get-secret-value --secret-id (terraform output -raw database_direct_url_secret_arn) --query SecretString --output text | ConvertFrom-Json).DIRECT_DATABASE_URL
   $appPw  = (aws secretsmanager get-secret-value --secret-id (terraform output -raw database_url_secret_arn) --query SecretString --output text | ConvertFrom-Json).DB_PASSWORD
   psql $direct -c "CREATE ROLE hrms_app LOGIN PASSWORD '$appPw';"
   ```
   Then run the repository migrations (`db/scripts/migrate.mjs`) as the migration owner so the
   RLS policies and grants from `db/migrations` apply to `hrms_app`.
4. Redeploy the ECS services (`aws ecs update-service --force-new-deployment ...`) or let the
   next image deploy pick up the PgBouncer-backed connection.

## One-time manual steps

- **ACM certificate + DNS validation**: request a public certificate for `domain_name` in
  `ap-south-1`, add the validation CNAME at your DNS provider, wait for `ISSUED`, then put the
  ARN in `certificate_arn`. This module does not create the certificate or the hosted zone.
- **DNS**: after apply, point `domain_name` at the ALB (`alb_dns_name`, use a CNAME or an alias
  with `alb_zone_id`).
- **Cognito domain and email**: the user pool domain is created from `cognito_domain_prefix`
  (must be globally unique). Email uses Cognito's default sender (limited daily volume) until
  you verify an SES identity in `ap-south-1` and switch the pool's email configuration to SES.
- **Cognito users**: the pool starts empty. Invite the first admin with
  `aws cognito-idp admin-create-user ...` or build the app's user-management flow.
- **Secrets**: Terraform creates three secrets with generated credentials: the database URL
  (through PgBouncer), the direct database URL (for migrations) and the session secret that signs
  the session cookie. Rotating the database credentials later is a deliberate `terraform apply`
  (new random password) plus a DB `ALTER ROLE` and an ECS redeploy; do not edit secrets by hand.
  Rotating the **session secret** signs every user out - that is the way to revoke every session
  at once. Secret injection is granted to the **execution role** (the role ECS uses to resolve
  `secrets` at task start), scoped to exactly these three ARNs; the api/worker task roles have no
  Secrets Manager access at all.
- **Sign-in**: the OAuth callback lands on the **API** (`https://api.<domain>/v1/auth/callback`),
  because the API is what exchanges the authorisation code for tokens and creates the session; it
  then sends the browser to the web app's `/auth/callback` landing page. The Cognito app client is
  registered with that API URL as its only callback. The session cookie is issued for the shared
  parent domain (`COOKIE_DOMAIN`, `.<domain_name>`) so the web app and the API - which live on
  sibling hosts - see the same cookie.
- **Alarm email**: set `alarm_email` and confirm the SNS subscription email.
- **Restore drill**: restore the prod instance from a PITR point into a temporary instance and
  run `db/scripts/verify-rls.mjs` against it before go-live. The procedure is rehearsed locally by
  `node db/scripts/restore-drill.mjs`: dump, restore into a scratch database, give it its app role,
  run the isolation proof against the RESTORED copy, compare the row counts, drop the scratch. A
  restore that loses the row-level security is not a restore, so the proof is part of the drill.

## Egress: why NAT *and* VPC endpoints

The design keeps **one** NAT gateway (not one per AZ) and adds endpoints where the data path
matters:

- **S3 gateway endpoint** (free): ECR image layers and payslip/export traffic stay inside AWS.
- **Interface endpoints** for `ecr.api`, `ecr.dkr`, `secretsmanager`: hit on every task start.
- **NAT gateway** remains for everything else: Docker Hub pulls (PgBouncer image), Cognito JWKS,
  third-party APIs (bank/statutory/SMTP) and CloudWatch Logs (log volume is tiny, a fourth
  interface endpoint costs more than it saves).

There is no conflict: endpoints are more specific routes inside the VPC; NAT is the default
route for the rest. The database subnet has **no** default route at all.

Interface endpoints are billed per AZ-hour, so they cost roughly as much as the NAT at this
scale. If cost ever matters more than the requirement, restrict the endpoint subnets to one AZ
(halves the cost, loses AZ redundancy).

## S3 access

Uploads (presigned PUT or SDK) must send `x-amz-server-side-encryption: aws:kms`; the bucket
policy denies unencrypted `PutObject`. Browser uploads are limited to `app_origin` by CORS, and
payslip downloads should use short-lived presigned GET URLs rather than public objects.

## PgBouncer and tenancy

The app opens a transaction per request and issues `SET LOCAL app.tenant_id` so RLS evaluates
per statement. Session-level settings must never leak across pooled connections, therefore:

- `pool_mode = transaction` (never session pooling),
- `SERVER_RESET_QUERY = DISCARD ALL`,
- Postgres side: `idle_in_transaction_session_timeout = 60s` and
  `max_prepared_transactions = 0` (two-phase commit cannot work through transaction pooling).

The app connects to `pgbouncer.<namespace>:6432` over plain TCP inside the VPC; PgBouncer
connects to RDS with TLS (`SERVER_TLS_SSLMODE=require`) because `rds.force_ssl = 1`.

## Cost estimate (prod shape)

Approximate on-demand `ap-south-1` prices; verify with the AWS Pricing Calculator before committing.
Assumptions: 1 API + 1 worker task (0.5 vCPU/1 GiB), 1 PgBouncer task (0.25 vCPU/0.5 GiB),
`db.t4g.medium` Multi-AZ with 20 GiB gp3, 3 interface endpoints across 2 AZs, 1 NAT, modest
traffic, ₹85/USD.

| Item | USD/month |
|---|---|
| RDS `db.t4g.medium` Multi-AZ + storage + backups | ~150 |
| Fargate (api + worker + pgbouncer) | ~50 |
| NAT gateway (fixed + small data) | ~33 |
| Interface endpoints (3 × 2 AZs) | ~44 |
| ALB | ~20 |
| WAF (ACL + 2 rules) | ~7 |
| CloudWatch logs/metrics/alarms, S3, KMS, Secrets Manager, ECR | ~13 |
| Cognito, ACM | 0 (free tier) |
| **Total** | **~310–330 (~₹26,000–28,000)** |

Dev is the same topology with `db.t4g.micro` Single-AZ: roughly **$170–180 (~₹15,000)**. The
fixed edge/network items (NAT, ALB, WAF, endpoints) dominate at this size. The architecture
doc's ₹12–18k band assumed a leaner single-AZ shape; Multi-AZ `t4g.medium`, PITR and the
endpoint set are the difference.

## Cost estimate: pilot vs production

Pilot (ADR-013 shape: db.t4g.micro single-AZ, no interface endpoints, worker on Spot, 14-day logs, 1 API + 1 worker + 1 web task, 1 PgBouncer):

| Item | USD/month |
|---|---|
| RDS db.t4g.micro single-AZ + 20 GiB gp3 + 7-day backups | ~15 |
| Fargate (api + worker + web + pgbouncer, ~2 vCPU/4 GiB total) | ~55 |
| NAT gateway (fixed + small data) | ~33 |
| ALB | ~20 |
| WAF (ACL + 2 rules) | ~7 |
| CloudWatch logs/metrics/alarms, S3, KMS, Secrets Manager, ECR (x2) | ~15 |
| Cognito, ACM | 0 |
| **Total pilot** | **~145 (~12,000)** |

Production (Multi-AZ db.t4g.medium, interface endpoints, 30-day logs, no Spot savings lost? worker stays Spot):

| Item | USD/month |
|---|---|
| RDS db.t4g.medium Multi-AZ + storage + 30-day backups | ~150 |
| Fargate (api + worker + web + pgbouncer) | ~55 |
| NAT gateway | ~33 |
| Interface endpoints (3 x 2 AZs) | ~44 |
| ALB | ~20 |
| WAF | ~7 |
| CloudWatch/S3/KMS/Secrets/ECR | ~15 |
| **Total production** | **~324 (~27,000)** |

Assumptions: ap-south-1 on-demand pricing, 1 USD = 83 INR, modest traffic, no data transfer beyond NAT. The web service adds ~USD 12-18/month (0.5 vCPU/1 GiB, one task) on top of the prior estimate.

## Variables that must be set before the first apply

| Variable | Why |
|---|---|
| `environment` | no default; drives every prod flag |
| `domain_name` | no default; used for Cognito callbacks and CORS |
| `certificate_arn` | required in prod/staging for HTTPS; empty only for HTTP dev |
| `image_tag` | must be an existing immutable ECR tag for api/worker (push the image first) |
| `web_image_tag` | immutable ECR tag for the web image (push apps/web/Dockerfile first) |
| `api_public_base_url` | public API base URL the browser calls (default derives https://api.<domain>) |
| `rds_instance_class` | `db.t4g.medium` in prod |
| `log_retention_days` | 90 in prod |
| `alarm_email` | recommended, otherwise alarms only go to SNS |
| `cognito_domain_prefix` | set it if the default `hrms-<env>-<account>` is taken |
| `pgbouncer_image` | pin a concrete tag instead of `latest` |

Everything else has a safe default in `variables.tf`; `terraform.tfvars.example` documents all
of them.

## Deliberately out of scope

- ACM certificate creation/validation and Route 53 records (manual, see above).
- S3 remote state backend (documented, not created).
- Cross-region backup replication: the constraint is `ap-south-1` only. `ap-south-2`
  (Hyderabad, still India) is the natural later target if ARCHITECTURE.md ADR-15's
  cross-region copy is picked up.
- CloudFront in front of S3 (presigned S3 URLs are used; CloudFront can be added later).
- CI/CD (GitHub Actions OIDC roles), WAF logging, VPC flow logs, AWS Backup vault, and
  ElastiCache/SQS/Temporal: all deferred by the architecture's triggers.
