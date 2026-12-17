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
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json

# Install dev dependencies (esbuild is one) for the app + its workspace
# dependencies only — never the web app's Next.js/React tree.
ARG APP=api
RUN npm ci --no-audit --no-fund --prefer-offline --fetch-retries=5 --fetch-retry-maxtimeout=120000 --include-workspace-root \
    --workspace=@hrms/api --workspace=@hrms/worker \
    --workspace=@hrms/payroll-runner --workspace=@hrms/payroll-engine \
    --workspace=@hrms/money --workspace=@hrms/attendance-sheet \
    --workspace=@hrms/importers --workspace=@hrms/payslip

COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker

ENV APP=${APP}
RUN npx esbuild "apps/${APP}/src/main.ts" \
  --bundle \
  --platform=node \
  --target=node22 \
  --format=esm \
  --outfile="dist/${APP}.js" \
  --packages=external \
  --log-level=warning \
  && node -e "const fs=require('fs');const p='dist/'+process.env.APP+'.js';if(!fs.existsSync(p)){console.error('bundle missing: '+p);process.exit(1)};console.log('bundle ok: '+p+' ('+fs.statSync(p).size+' bytes)')"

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
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/worker/package.json ./apps/worker/package.json

ARG APP=api
RUN npm ci --omit=dev --no-audit --no-fund --include-workspace-root \
    --workspace=@hrms/api --workspace=@hrms/worker \
    --workspace=@hrms/payroll-runner --workspace=@hrms/payroll-engine \
    --workspace=@hrms/money --workspace=@hrms/attendance-sheet \
    --workspace=@hrms/importers --workspace=@hrms/payslip

COPY --from=build /app/dist/${APP}.js ./dist/${APP}.js

# The app role needs no privileges: run as the image's built-in non-root user.
USER node

EXPOSE 3000
# The worker image overrides this at run time: docker run ... node dist/worker.js
CMD ["node", "dist/api.js"]
