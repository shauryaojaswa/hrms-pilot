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

**What is missing (it needs an AWS account):** the account itself, the domain,
and the ACM certificate.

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

## 6. The application role (once)

The migration creates the `hrms_app` role as `NOLOGIN`, because a role that can
log in before its grants exist is a role with the wrong grants. After the first
apply:

```powershell
$direct = (aws secretsmanager get-secret-value --secret-id (terraform output -raw database_direct_url_secret_arn) `
  --query SecretString --output text | ConvertFrom-Json).DIRECT_DATABASE_URL
$appPw  = (aws secretsmanager get-secret-value --secret-id (terraform output -raw database_url_secret_arn) `
  --query SecretString --output text | ConvertFrom-Json).DB_PASSWORD
psql $direct -c "CREATE ROLE hrms_app LOGIN PASSWORD '$appPw';"
```

Then the migrations, as the migration owner:

```powershell
node db/scripts/migrate.mjs
node db/scripts/verify-rls.mjs      # must answer: 121 checks, 0 failures
```

## 7. The first image

**The ordering matters, and it is the one thing a first deploy gets wrong.** The ECR
repositories are created *by Terraform*, and the ECS services need the image to already exist
before they can start. So the first apply is staged:

```powershell
cd infra/terraform

# 1. The repositories only. Nothing else is created yet.
terraform apply -target=aws_ecr_repository.api -target=aws_ecr_repository.web

# 2. Build and push the images (the api/worker image and the web image).
cd ../..
.\infra\scripts\push-images.ps1
#    -> prints the image_tag to put in envs/prod.tfvars

# 3. Everything else.
cd infra/terraform
terraform apply -var-file=envs/prod.tfvars
```

The script reads the registry and the repository prefix from the Terraform state, logs in to ECR
with the credentials you already configured, builds both images, pushes them and prints the tag.
The tag is **immutable** (the repositories are `IMMUTABLE`), so it must never be reused: the
default is the date and the short commit sha.

The CI's `deploy` job does the same thing with OIDC and no keys - but that job has never run on
this repository (there is no remote), so the pilot's first deploy comes from here.

## 8. Prove it before you trust it

```powershell
# The isolation proof against the DEPLOYED database, not a laptop's.
$env:DATABASE_URL = <the direct URL>
$env:APP_DATABASE_URL = <the pooled URL>
node db/scripts/verify-rls.mjs

# The restore drill, on the deployed instance.
node db/scripts/restore-drill.mjs
```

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

---

## If something goes wrong

| Symptom | What it usually is |
|---|---|
| `terraform init` cannot reach the bucket | the state bucket is in another region or account; `backend.hcl` must name the bucket in **the same** account |
| the API task will not start | the image tag in the tfvars does not exist in ECR, or the encryption key is not in the task definition |
| `CREATE ROLE hrms_app` says it exists | the migrations already created it; the role is `NOLOGIN` until this step |
| the web app cannot sign in | the cookie domain is not the shared parent of the two hosts, or the OAuth callback does not match the Cognito client |
| the RLS check fails on the deployed database | the migration ran as the wrong role; re-run `node db/scripts/migrate.mjs` as the owner |
