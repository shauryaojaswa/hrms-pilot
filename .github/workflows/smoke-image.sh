#!/usr/bin/env bash
set -euo pipefail
APP="${1:-api}"
IMAGE="hrms-${APP}:ci"
docker build --build-arg "APP=${APP}" -t "${IMAGE}" .
if [ "${APP}" = "api" ]; then
  docker run -d --name smoke -p 3000:3000 \
    -e NODE_ENV=development -e PORT=3000 -e AUTH_MODE=dev \
    -e DATABASE_URL="postgres://postgres:postgres@host.docker.internal:5432/hrms" \
    -e APP_DATABASE_URL="postgres://postgres:postgres@host.docker.internal:5432/hrms" \
    "${IMAGE}"
  sleep 5
  curl -fsS http://localhost:3000/health
  docker rm -f smoke
fi
echo "smoke ok: ${APP}"