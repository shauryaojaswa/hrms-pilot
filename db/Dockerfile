# syntax=docker/dockerfile:1
# The database tooling image: migrations, app-role bootstrap, the RLS proof and
# the demo seed, runnable as a one-off ECS task INSIDE the private VPC.
#
# WHY IT EXISTS
#
# RDS has no public endpoint (publicly_accessible = false, isolated subnets), so
# `node db/scripts/migrate.mjs` cannot be run from a laptop against the
# deployed database. The API image carries only the bundled server, not the db
# scripts. This image carries the scripts and pg, nothing else, and is pushed
# to the API repository under a distinct tag (the repositories are IMMUTABLE).
#
#   docker build -f db/Dockerfile -t hrms-db-tools:<tag> .
#   .\infra\scripts\push-db-tools.ps1 -Tag db-tools-<date>-<sha>
#
# The scripts take their connection strings from the environment
# (DATABASE_URL, APP_DATABASE_URL), which the task definition fills from
# Secrets Manager.
FROM node:22-alpine
WORKDIR /app

COPY db/scripts ./db/scripts
COPY db/migrations ./db/migrations

# The Amazon RDS root CA for this region: `pg` 8.23 verifies the certificate
# chain even for `sslmode=require`, and RDS is signed by Amazon's own root,
# which Node does not trust by default. See certs/README.md.
COPY certs/rds-ap-south-1-bundle.pem /etc/ssl/certs/rds-ap-south-1-bundle.pem

# Same pg major/minor as the repo's lockfile.
RUN npm init -y >/dev/null 2>&1 && npm install --no-audit --no-fund pg@8.23.1

ENV NODE_ENV=production
USER node

CMD ["node", "db/scripts/migrate.mjs"]
