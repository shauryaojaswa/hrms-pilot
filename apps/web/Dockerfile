# syntax=docker/dockerfile:1
# The web app: a production Next.js build served by a non-root user.
#
#   docker build -f apps/web/Dockerfile -t hrms-web .
#
# Two rules that matter here:
#   1. `npm ci` needs EVERY workspace manifest present, even the ones this
#      image never uses (the API and worker images must never contain Next.js
#      or React, and this image must never contain the API's code).
#   2. The runtime stage carries only the standalone server output and the
#      static assets - not the build toolchain.

ARG NODE_VERSION=22

# ---------------------------------------------------------------------------
# Deps: the production dependencies of the web workspace
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app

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

RUN npm ci --no-audit --no-fund --prefer-offline --fetch-retries=5 --fetch-retry-maxtimeout=120000 \
    --include-workspace-root --workspace=@hrms/web

# ---------------------------------------------------------------------------
# Build: the production Next.js bundle
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# NEXT_PUBLIC_* values are baked into the bundle at BUILD time: the API's
# public URL has to be known here, not at run time.
ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:3000
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL
# The auth mode is baked in the same way: 'dev' shows the tenant/user form,
# 'jwt' shows the button that starts the hosted-UI sign-in. The deployed
# build uses 'jwt'; the local production-shaped stack uses 'jwt' too, so the
# production sign-in path can be run and tested locally.
ARG NEXT_PUBLIC_AUTH_MODE=dev
ENV NEXT_PUBLIC_AUTH_MODE=$NEXT_PUBLIC_AUTH_MODE
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build -w @hrms/web

# ---------------------------------------------------------------------------
# Runtime: the standalone server, the static assets, nothing else
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3001
ENV NEXT_TELEMETRY_DISABLED=1
# Bind every interface, not the container's own name.
#
# The standalone server binds `process.env.HOSTNAME`, and in a container that
# is the container's name - so the image's own health check (which asks
# 127.0.0.1) could not reach it and the container reported itself unhealthy
# while serving perfectly well. On Fargate the same setting makes the task
# answer on its private address, which is what the load balancer targets.
ENV HOSTNAME=0.0.0.0

# The next user is not root: a container that does not need root is a
# container that cannot be root.
RUN addgroup -S -g 1001 hrms && adduser -S -u 1001 -G hrms hrms

COPY --from=build --chown=hrms:hrms /app/apps/web/.next/standalone ./
COPY --from=build --chown=hrms:hrms /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=hrms:hrms /app/apps/web/public ./apps/web/public
COPY --from=build --chown=hrms:hrms /app/apps/web/next.config.mjs ./apps/web/next.config.mjs

USER hrms
EXPOSE 3001

# The load balancer probes /login: it is a real page and it never needs a
# database, so a probe cannot fail because the database is slow.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/web/server.js"]
