# The deploy, step by step

> **Before the first apply, run the deployed shape locally.** `infra/docker-compose.local.yml`
> runs the same images, the same topology and the same connection path as this Terraform
> (the app role through PgBouncer, the production environment contract, the production
> sign-in path). It is not a convenience: it found three defects that nothing else could
> see - the image could not start at all, a **fresh database could not migrate** (so a new
> deployment would have come up without its rate limits), and the pooler listened on the
> wrong port. See ADR-018.
>
> ```powershell
> .\infra\scripts\init-local-stack.ps1
> docker compose --env-file infra/docker-compose.local.env -f infra/docker-compose.local.yml up -d
> node tools/production-signin-check.mjs
> ```

**After the apply:** put the alarm email and the owner in place
(`alarm_email` in the Terraform variables, and the named owner in
`docs/SUPPORT-OWNERSHIP.md`), then run the two proofs in step 8.

**Written:** 18 Dec 2026. Everything below is a command you can run and a thing
you can check. The order matters: the state must exist before Terraform can
write to it, and the application role must exist before the migrations can
grant to it.

**What is already done on this machine:**

| | |
|---|---|
| AWS CLI | `aws-cli/2.44.3`, installed for the current user (`%LOCALAPPDATA%\Programs\Amazon\AWSCLIV2\aws.exe`) — no administrator rights needed |
| Terraform | 1.9.x (in the tools directory) |
| The state | remote and locked: an S3 bucket + a DynamoDB lock table, created by `infra/scripts/bootstrap-backend.ps1` |
| The images | three, all building: `api`, `worker`, `web` |
| The deploy role | a **separate** role from the image-push role, scoped to a GitHub environment with a required reviewer |

**What is missing (it needs an AWS account):** the domain and the ACM
certificate - only for a client-facing deployment. A TEST deployment needs
neither: `use_cloudfront = true` puts CloudFront's own free HTTPS hostname in
front of the load balancer (see "The CloudFront test host" below).

**The first pilot deployment (19 Dec 2026):** account 932432120879,
`ap-south-1`, `use_cloudfront = true`, the minimum-cost shape of ADR-013 (one
`db.t4g.micro`, one NAT gateway, the worker on Spot, no paid interface
endpoints). The hostname is `d2fra7jilxrhj8.cloudfront.net`; the API and the
web app share it and the ALB splits them by path.

---

## 1. Credentials

> **Terraform is installed for this user** at `C:\Users\ojaswa\.local\bin\terraform.exe`
> (v1.9.8, the version CI uses is 1.9.0 and the repo requires >= 1.5.0). It is on the PATH of
> this session; if a new shell does not see it, add that folder to the PATH. `terraform fmt
> -check -recursive` and `terraform validate` both pass on the committed configuration.

```powershell
aws configure
# AWS Access Key ID:     <from the account>
# AWS Secret Access Key: <from the account>
# Default region name:  ap-south-1
# Default output format: json

aws sts get-caller-identity     # must answer with an account id
```

The keys are **IAM user** keys with the permissions the stack needs, or — better
— use an SSO profile or a role assumption instead of a long-lived key. Nothing
in this repository stores a key.

## 2. The remote state (once per account)

```powershell
.\infra\scripts\bootstrap-backend.ps1 -Environment prod
```

This creates `hrms-prod-tfstate` (versioned, encrypted, public access blocked)
and `hrms-prod-tfstate-locks`, and writes `infra/terraform/backend.hcl`. It is
idempotent.

## 3. The certificate and the domain

The certificate is **not** created by Terraform (it is created by hand, and the
ACM certificate must live in the same region as the load balancer):

```powershell
aws acm request-certificate --domain-name <your-domain> --validation-method DNS `
  --region ap-south-1 --query CertificateArn --output text
```

Then add the CNAME the command prints to the domain's DNS, and wait for:

```powershell
aws acm describe-certificate --certificate-arn <arn> --region ap-south-1 `
  --query Certificate.Status --output text     # must be ISSUED
```

## 4. The variables

```powershell
Copy-Item infra/terraform/envs/prod.tfvars.example infra/terraform/envs/prod.tfvars
```

Fill in `domain_name`, `certificate_arn` and `image_tag`. Everything else has a
sensible minimum-cost default (ADR-013): a single-AZ `db.t4g.micro`, one NAT
gateway, the worker on Spot, no paid interface endpoints.

## 5. Plan, then apply

```powershell
cd infra/terraform
terraform init -backend-config=backend.hcl
terraform plan  -var-file=envs/prod.tfvars -out=prod.tfplan
terraform apply prod.tfplan
```

**Read the plan before you apply it.** It creates a database, a load balancer,
a Cognito user pool and a set of IAM roles; the plan is the only place you see
what it is about to do.

**A `terraform apply` without `-auto-approve` on a pipeline fails at the
approval prompt** ("error asking for approval: EOF"), because there is no
terminal to answer it. Use `-auto-approve` for a non-interactive apply, and
keep reading the plan.

**A first apply is usually two applies.** The repositories, the load balancer
and the distribution have to exist before the images can be pushed and the
services can start:

```powershell
# stage 1: the repositories, the ALB and CloudFront (the distribution's
# hostname is assigned here, so the full apply can use it)
terraform apply -var-file=envs/prod.tfvars -auto-approve `
  -target=aws_ecr_repository.api -target=aws_ecr_repository.web `
  -target=aws_cloudfront_distribution.app -target=aws_internet_gateway.main `
  -target=aws_route_table.public -target=aws_route.public_internet `
  -target=aws_route_table_association.public

# stage 2: everything else
terraform apply -var-file=envs/prod.tfvars -auto-approve
```

The internet gateway and the public route table are in the target list for a
reason: the ALB's subnets need them, and a targeted apply that creates a
subnet without its gateway creates the subnet in a state the load balancer
rejects (`InvalidSubnet: VPC ... has no internet gateway attached`).

## 6. The application role and the migrations (once)

The database is in isolated subnets with **no public endpoint**, so nothing
here runs from a laptop. `db/Dockerfile` builds a small db-tools image (the
`db/scripts` + `pg`); Terraform creates the `hrms-<env>-db-tools` task
definition with the private subnets, the PgBouncer security group (the only
group the database accepts) and the database secrets; and
`infra/scripts/run-db-task.ps1` runs one command in it as a one-off ECS task
and prints its log + exit code.

The order matters: the migration creates `hrms_app` as **NOLOGIN** and grants
it the schema; the role gets LOGIN only after the grants exist.

**The connection to RDS is verified, not merely encrypted.** `pg` 8.23 checks
the server's certificate chain even for `sslmode=require`, and RDS is signed
by Amazon's own root CA - which is not in Node's trust store. The ap-south-1
bundle therefore lives in `certs/`, is copied into every image that talks to
the database, and is named by the connection string
(`sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-ap-south-1-bundle.pem`).
Without it the deployed migration task fails with
`SELF_SIGNED_CERT_IN_CHAIN`. See `certs/README.md`.

```powershell
# 0. Build and push the db-tools image (its tag goes in db_tools_image_tag).
.\infra\scripts\push-db-tools.ps1

# 1. The migrations, as the owner (master) role.
.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/migrate.mjs'

# 2. LOGIN + password for hrms_app. Its password is the DB_PASSWORD secret that
#    PgBouncer and the API already use, so it is never copied by hand.
.\infra\scripts\run-db-task.ps1 -Command 'export APP_DATABASE_URL="postgresql://hrms_app:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}?sslmode=require"; node db/scripts/ensure-app-role.mjs'

# 3. Optional: a demo tenant to explore the UI with (prints its tenant id).
.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/seed-demo.mjs'
```

The API and worker tasks crash-loop until step 2 finishes - they cannot connect
as `hrms_app` before it can log in - and ECS brings them up on its next retry.

## 7. The first images

**The ordering matters, and it is the one thing a first deploy gets wrong.** The ECR
repositories are created *by Terraform*, and the ECS services need the image to already exist
before they can start. So the first apply is staged:

```powershell
cd infra/terraform

# 1. The repositories only. Nothing else is created yet.
terraform apply -target=aws_ecr_repository.api -target=aws_ecr_repository.web

# 2. Build and push the images (the api/worker image and the web image).
cd ../..
.\infra\scripts\push-images.ps1 -ApiBaseUrl https://api.<domain>
#    -> prints the image_tag to put in envs/prod.tfvars

# 3. Everything else.
cd infra/terraform
terraform apply -var-file=envs/prod.tfvars
```

`-ApiBaseUrl` is required because Next.js bakes `NEXT_PUBLIC_*` values into the
bundle at **build** time: a web image built without it carries `dev` sign-in and
`localhost` as the API. The script also passes `NEXT_PUBLIC_AUTH_MODE=jwt`.

The script reads the registry and the repository prefix from the Terraform state, logs in to ECR
with the credentials you already configured, builds both images, pushes them and prints the tag.
The tag is **immutable** (the repositories are `IMMUTABLE`), so it must never be reused: the
default is the date and the short commit sha.

The CI's `deploy` job does the same thing with OIDC and no keys - but that job has never run on
this repository (there is no remote), so the pilot's first deploy comes from here.

## 8. Prove it before you trust it

```powershell
# The isolation proof against the DEPLOYED database (121 checks, 0 failures).
# The connection strings come from the task definition - a command is just a
# command, and no password travels through a command line.
.\infra\scripts\run-db-task.ps1 -Command 'node db/scripts/verify-rls.mjs'

# The restore drill on RDS: snapshot, restore to a NEW instance, prove the
# copy is row-for-row identical and still tenant-isolated, then delete both.
.\infra\scripts\restore-drill-rds.ps1

# The whole deployment, through five independent doors.
node tools/deployed-check.mjs
```

`tools/deployed-check.mjs` is the one that says whether a pilot user could
actually use the product: the edge, the origin, the services, the database
and the identity, and then the three behaviours that decide it - the session
cookie is `Secure`, an unauthenticated request is refused, and CORS names
the deployed origin.

The restore drill on RDS is a snapshot restored to a **new** instance (the
scratch-database drill in `db/scripts/restore-drill.mjs` uses `docker exec`
and is the local one): take a snapshot, restore it to a `db.t4g.micro` in the
same subnet group and security group, run the isolation proof against the
restored instance with the restored master credentials, compare row counts,
delete the restored instance and its snapshot. The measured result is in
`docs/RPO-RTO.md`.

## 9. The sign-in

Cognito's hosted domain is a Terraform output. The OAuth callback must be the
**API** (`https://api.<domain>/v1/auth/callback`), because the API is what
exchanges the authorisation code for tokens and creates the session; it then
redirects the browser to the web app's `/auth/callback`.

### The identity provider's settings

The API reads these (see `apps/api/src/auth/cognito-verifier.ts` and
`apps/api/src/session/session.service.ts`):

| Variable | What it is |
|---|---|
| `COGNITO_USER_POOL_ID` | the pool id; the region is taken from its prefix |
| `COGNITO_CLIENT_ID` | the SPA app client (public, no secret, PKCE) |
| `COGNITO_DOMAIN` | the hosted UI's base URL - the **browser** opens `<domain>/oauth2/authorize` |
| `COGNITO_ISSUER` | the `iss` claim the token must carry, and what the API compares it against |
| `COGNITO_JWKS_URL` | where the API fetches the signing keys. Defaults to `<issuer>/.well-known/jwks.json` |
| `COGNITO_TOKEN_URL` | where the API exchanges the code. Defaults to `<domain>/oauth2/token` |
| `COGNITO_REDIRECT_URI` | the callback. Defaults to `<API_PUBLIC_URL>/v1/auth/callback` |

**Why the last two are separate:** behind a load balancer the browser and the
API reach the provider by different names, and the ISSUER is only ever
compared as a string. In the deployed shape all three are the provider's own
address and the defaults are right; in the local stack (ADR-018) the browser
uses `localhost` and the API uses the service name inside the network. One
issuer, two addresses - and the check that proves it (`tools/production-signin-check.mjs`)
runs the whole flow in a browser.

### A real user needs the two claims

The API takes the tenant and the roles **only** from the verified token:
`custom:tenant_id` (a tenant UUID) and `custom:roles` (comma-separated role
names, see `docs/FEATURE-MATRIX.md` / the RBAC roles). The pool declares both
as custom attributes (`cognito.tf`); a user without them signs in and every
request is refused. There is no self-service signup/invite screen yet, so the
first user is created with the CLI and pointed at a tenant from
`seed-demo.mjs` (or an onboarded client):

```powershell
.\infra\scripts\create-test-user.ps1 -TenantId <tenant-uuid> -Email pilot-admin@example.com
```

The script sets the two claims on the same call it creates the user (a user
without a tenant is a user who signs in and is refused by every request), and
writes a generated password to a file only the operator can read - a password
in a terminal is a password in a screenshot, a shell history and a scrollback.

### The CloudFront test host (no client domain yet)

The session cookie is marked `Secure` in production, and a browser drops a
Secure cookie over plain HTTP - so testing the sign-in needs an HTTPS hostname.
Before a client domain exists, `use_cloudfront = true` puts CloudFront's own
free `*.cloudfront.net` hostname (default certificate) in front of the ALB:

* the **one** hostname serves both web and API; the ALB splits them by path
  (`/v1/*` and `/health*` to the API, everything else to the web app) and the
  cookie is host-only (`COOKIE_DOMAIN` empty);
* the WAF is attached to the ALB and the ALB's own name stays reachable
  without it - acceptable for a test, not for client payroll data;
* the API sees CloudFront's edge IP in `X-Forwarded-For`, so the sign-in rate
  limit buckets by edge, not by person (again: test only).

The hostname is assigned at creation, so it takes two applies:

```powershell
# stage 1: repositories + ALB + CloudFront (see the model in cloudfront.tf)
terraform apply -var-file=envs/prod.tfvars `
  -target=aws_ecr_repository.api -target=aws_ecr_repository.web `
  -target=aws_cloudfront_distribution.app -target=aws_internet_gateway.main `
  -target=aws_route_table.public -target=aws_route.public_internet `
  -target=aws_route_table_association.public
$host_ = terraform output -raw cloudfront_domain_name

# build the web bundle with that hostname baked in, push, and set in tfvars:
#   domain_name = api_public_base_url = app_origin = "https://$host_"
#   use_cloudfront = true, certificate_arn = ""
.\infra\scripts\push-images.ps1 -ApiBaseUrl "https://$host_"

# stage 2: everything else, now with the real hostname (Cognito callback,
# COGNITO_DOMAIN, CORS and the API's public URL all take it).
terraform apply -var-file=envs/prod.tfvars
```

When a client's domain exists: `use_cloudfront = false`, a real
`certificate_arn`, `domain_name` = the client domain, and the web/API split is
by host (`<domain>` web, `api.<domain>` API) with the WAF on the ALB.

---

## If something goes wrong

| Symptom | What it usually is |
|---|---|
| `terraform init` cannot reach the bucket | the state bucket is in another region or account; `backend.hcl` must name the bucket in **the same** account |
| the API task will not start | the image tag in the tfvars does not exist in ECR, or the encryption key is not in the task definition |
| `CREATE ROLE hrms_app` says it exists | the migrations already created it; the role is `NOLOGIN` until this step |
| the web app cannot sign in | the cookie domain is not the shared parent of the two hosts, or the OAuth callback does not match the Cognito client |
| the RLS check fails on the deployed database | the migration ran as the wrong role; re-run `node db/scripts/migrate.mjs` as the owner |
