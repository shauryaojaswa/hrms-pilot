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

# ... but ECS/Fargate INJECTS its own HOSTNAME into the container (the task's
# private DNS name), overriding the ENV above: the deployed web container
# bound to ip-10-0-51-192... and its own health check, which asks
# 127.0.0.1, could not reach it - so every web task was killed as UNHEALTHY
# while serving perfectly well to the load balancer.
#
# Setting it in the START COMMAND is the only place that cannot be overridden
# from outside the container: the shell assigns it and then execs node, so
# `process.env.HOSTNAME` is 0.0.0.0 no matter what the platform injected.
ENV HOSTNAME=0.0.0.0

# The next user is not root: a container that does not need root is a
# container that cannot be root.
RUN addgroup -S -g 1001 hrms && adduser -S -u 1001 -G hrms hrms

# npm is not used by this image at ALL - the runtime stage only ever runs
# `node apps/web/server.js`, and nothing is installed here. But the base image
# carries the npm CLI, and npm carries its own dependency tree (cross-spawn,
# pacote, sigstore, tar, ip-address, http-cache-semantics, brace-expansion) at
# /usr/local/lib/node_modules/npm. Those were the image's only CRITICAL/HIGH
# findings, and none of them are ours: the lockfile does not contain most of
# them. A known-vulnerable tree that nothing executes has no business shipping.
#
# busybox is upgraded for the same reason, and WITHOUT `|| true`: a patch that
# silently did not apply is how the scanner came to be ignored for weeks.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && apk upgrade --no-cache busybox \
    && busybox | head -1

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

# The bind address is set HERE, in the command, and not only in the ENV above:
# ECS/Fargate injects its own HOSTNAME (the task's private DNS name) into the
# container, and the Next.js standalone server binds `process.env.HOSTNAME` -
# so the deployed web task bound to ip-10-0-51-192... and its own health
# check, which asks 127.0.0.1, could not reach it. Every web task was killed
# as UNHEALTHY while serving the load balancer perfectly well.
#
# A shell assignment cannot be overridden from outside the container: the
# shell sets it and then execs node, so `process.env.HOSTNAME` is 0.0.0.0
# whatever the platform injected.
CMD ["sh", "-c", "HOSTNAME=0.0.0.0 exec node apps/web/server.js"]
