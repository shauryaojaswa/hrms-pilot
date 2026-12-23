# syntax=docker/dockerfile:1
# Multi-stage build for the hrms monorepo (npm workspaces).
#
#   docker build --build-arg APP=api    -t hrms-api .
#   docker build --build-arg APP=worker -t hrms-worker .
#
# Two rules that matter here:
#   1. `npm ci` needs EVERY workspace manifest present, even the ones we are not
#      building (apps/web has Next.js, which the API image must never contain).
#   2. `--packages=external` keeps node_modules out of the bundle and lets the
#      runtime stage install only the production dependencies of the app being
#      built — that is what keeps the image small and the install fast.

ARG NODE_VERSION=22

# ---------------------------------------------------------------------------
# Build: bundle the selected app with esbuild
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app

# Every workspace manifest (npm ci fails if one is missing).
COPY package.json package-lock.json ./
COPY tsconfig.base.json tsconfig.json ./
COPY packages/attendance-sheet/package.json ./packages/attendance-sheet/package.json
COPY packages/importers/package.json ./packages/importers/package.json
COPY packages/money/package.json ./packages/money/package.json
COPY packages/payroll-engine/package.json ./packages/payroll-engine/package.json
COPY packages/payroll-runner/package.json ./packages/payroll-runner/package.json
COPY packages/payslip/package.json ./packages/payslip/package.json
COPY packages/letters/package.json ./packages/letters/package.json
COPY packages/form16/package.json ./packages/form16/package.json
COPY packages/tabular-export/package.json ./packages/tabular-export/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json

# Install dev dependencies (esbuild is one) for the app + its workspace
# dependencies only - never the web app's Next.js/React tree.
ARG APP=api
RUN npm ci --no-audit --no-fund --prefer-offline --fetch-retries=5 --fetch-retry-maxtimeout=120000 --include-workspace-root \
    --workspace=@hrms/api --workspace=@hrms/worker \
    --workspace=@hrms/payroll-runner --workspace=@hrms/payroll-engine \
    --workspace=@hrms/money --workspace=@hrms/attendance-sheet \
    --workspace=@hrms/importers --workspace=@hrms/payslip \
    --workspace=@hrms/letters --workspace=@hrms/form16 \
    --workspace=@hrms/tabular-export

COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker

ENV APP=${APP}
# The workspace packages are FIRST-PARTY code and must be IN the bundle.
#
# They point their package.json "main" at TypeScript sources
# (packages/*/src/index.ts), so leaving them external - which is what
# `--packages=external` does to every bare specifier - produced an image
# that could not start: Node resolved @hrms/payroll-runner to a .ts file and
# refused it. The image was never run in CI either (there is no remote), so
# the defect shipped.
#
# So the first-party packages are ALIASED to their sources, which esbuild
# compiles into the bundle, and everything else - the Nest tree, pg, jose -
# stays external and comes from the runtime stage's node_modules.
#
# BOTH bundles are built: the API and the worker are the SAME image with a
# different command (infra/terraform/ecs.tf runs `node dist/worker.js`), so an
# image carrying only the API's bundle cannot start the worker at all.
RUN npx esbuild "apps/api/src/main.ts" \
  --bundle \
  --platform=node \
  --target=node22 \
  --format=esm \
  --outfile="dist/api.js" \
  --packages=external \
  --alias:@hrms/money=./packages/money/src/index.ts \
  --alias:@hrms/payroll-engine=./packages/payroll-engine/src/index.ts \
  --alias:@hrms/payroll-runner=./packages/payroll-runner/src/index.ts \
  --alias:@hrms/attendance-sheet=./packages/attendance-sheet/src/index.ts \
  --alias:@hrms/importers=./packages/importers/src/index.ts \
  --alias:@hrms/payslip=./packages/payslip/src/index.ts \
  --alias:@hrms/letters=./packages/letters/src/index.ts \
  --alias:@hrms/form16=./packages/form16/src/index.ts \
  --alias:@hrms/tabular-export=./packages/tabular-export/src/index.ts \
  --log-level=warning \
  && npx esbuild "apps/worker/src/main.ts" \
  --bundle \
  --platform=node \
  --target=node22 \
  --format=esm \
  --outfile="dist/worker.js" \
  --packages=external \
  --alias:@hrms/money=./packages/money/src/index.ts \
  --alias:@hrms/payroll-engine=./packages/payroll-engine/src/index.ts \
  --alias:@hrms/payroll-runner=./packages/payroll-runner/src/index.ts \
  --alias:@hrms/attendance-sheet=./packages/attendance-sheet/src/index.ts \
  --alias:@hrms/importers=./packages/importers/src/index.ts \
  --alias:@hrms/payslip=./packages/payslip/src/index.ts \
  --alias:@hrms/letters=./packages/letters/src/index.ts \
  --alias:@hrms/form16=./packages/form16/src/index.ts \
  --log-level=warning \
  && node -e "const fs=require('fs');for(const a of ['api','worker']){const p='dist/'+a+'.js';if(!fs.existsSync(p)){console.error('bundle missing: '+p);process.exit(1)}const src=fs.readFileSync(p,'utf8');if(/from\s*[\"']@hrms\//.test(src)){console.error('the '+a+' bundle still imports a workspace package at runtime');process.exit(1)}console.log('bundle ok: '+p+' ('+fs.statSync(p).size+' bytes)')}"

# ---------------------------------------------------------------------------
# Runtime: production dependencies only, non-root
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/attendance-sheet/package.json ./packages/attendance-sheet/package.json
COPY packages/importers/package.json ./packages/importers/package.json
COPY packages/money/package.json ./packages/money/package.json
COPY packages/payroll-engine/package.json ./packages/payroll-engine/package.json
COPY packages/payroll-runner/package.json ./packages/payroll-runner/package.json
COPY packages/payslip/package.json ./packages/payslip/package.json
COPY packages/letters/package.json ./packages/letters/package.json
COPY packages/form16/package.json ./packages/form16/package.json
COPY packages/tabular-export/package.json ./packages/tabular-export/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json

ARG APP=api
RUN npm ci --omit=dev --no-audit --no-fund --include-workspace-root \
    --workspace=@hrms/api --workspace=@hrms/worker \
    --workspace=@hrms/payroll-runner --workspace=@hrms/payroll-engine \
    --workspace=@hrms/money --workspace=@hrms/attendance-sheet \
    --workspace=@hrms/importers --workspace=@hrms/payslip \
    --workspace=@hrms/letters --workspace=@hrms/form16 \
    --workspace=@hrms/tabular-export

COPY --from=build /app/dist/api.js ./dist/api.js
COPY --from=build /app/dist/worker.js ./dist/worker.js

# Take npm OUT of the shipped image.
#
# The base image carries the npm CLI, and npm carries its own dependency tree
# (cross-spawn, pacote, sigstore, tar, ip-address, http-cache-semantics,
# brace-expansion) at /usr/local/lib/node_modules/npm. The image scan found 36
# findings there, one CRITICAL - and NONE of them are our dependencies: our
# lockfile does not contain most of those packages at all. They are npm's.
#
# Nothing in this image runs npm. The API is `node dist/api.js`, the worker is
# `node dist/worker.js`, and the migration task is `node db/scripts/migrate.mjs`.
# So npm is dead weight that ships a known-vulnerable tree into production.
#
# It has to survive the install above - `npm ci` is what builds the runtime
# tree - so it is removed after it.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && node -e "console.log('npm removed; node ' + process.version)"

# The OS packages the base image ships also age: busybox carried three HIGH
# advisories with a fixed version available. Patching them here keeps the
# remediation with the image rather than with a base-image digest nobody
# remembers to move.
#
# NO `|| true`. A patch that silently did not apply is how the scanner came to
# be ignored in the first place - if this cannot upgrade, the build must fail
# and say so, not ship the vulnerable package quietly.
RUN apk upgrade --no-cache busybox && busybox | head -1

# The payslip PDF embeds a Unicode font (the rupee sign is not in the
# standard PDF fonts). The renderer resolves it next to the bundle, so the
# assets travel with it.
COPY --from=build /app/packages/payslip/assets ./assets

# The offer letter embeds the SAME font and resolves it the same way - next
# to the bundle, in ./assets. Its copies are byte-identical to the payslip's
# (the design allows either package to own them); they are copied here so the
# image does not depend on which package happens to be installed.
COPY --from=build /app/packages/letters/assets ./assets

# The tax certificate embeds the same font and resolves it next to the bundle
# (./assets from dist/api.js); its copies are byte-identical to the others.
COPY --from=build /app/packages/form16/assets ./assets

# The Amazon RDS root CA for this region.
#
# `pg` 8.23 verifies the server's certificate chain even for
# `sslmode=require`, and RDS is signed by Amazon's own root - which is not in
# Node's trust store. Without this file the connection to the deployed
# database fails with SELF_SIGNED_CERT_IN_CHAIN. See certs/README.md.
COPY certs/rds-ap-south-1-bundle.pem /etc/ssl/certs/rds-ap-south-1-bundle.pem

# The app role needs no privileges: run as the image's built-in non-root user.
USER node

EXPOSE 3000
# The worker image overrides this at run time: docker run ... node dist/worker.js
CMD ["node", "dist/api.js"]
