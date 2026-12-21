#!/usr/bin/env bash
# Checks the production setup in deploy/ and the backup and restore steps in
# docs/self-hosting.md against a locally built image. Needs Docker with Compose,
# and ports 80 and 443 free. Used by CI.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=ghcr.io/utopia4163/chore-board
docker build -q -t "$IMAGE:check" .
work=$(mktemp -d)
cd deploy
printf 'DOMAIN=localhost\nPOSTGRES_PASSWORD=check-password\nCHORE_BOARD_VERSION=check\n' > .env
dc() { docker compose -p cbcheck "$@"; }
cleanup() { dc down -v >/dev/null 2>&1 || true; rm -f .env; }
trap cleanup EXIT

wait_health() {
  for _ in $(seq 40); do curl -ksf https://localhost/api/health >/dev/null && return 0; sleep 2; done
  dc logs; echo "app never became healthy"; exit 1
}
signin() { curl -ks -o /dev/null -w '%{http_code}' -c "$work/jar" -H 'Content-Type: application/json' -H 'Origin: https://localhost' \
  -d '{"email":"bo@example.test","password":"correct horse battery"}' https://localhost/api/auth/login; }

dc up -d
wait_health
echo "up behind Caddy with HTTPS: ok"
code=$(curl -ks -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -H 'Origin: https://localhost' \
  -d '{"householdName":"Backup Test","name":"Bo","email":"bo@example.test","password":"correct horse battery"}' https://localhost/api/auth/signup)
[ "$code" = 200 ] || [ "$code" = 201 ] || { echo "sign-up gave $code"; exit 1; }
[ "$(signin)" = 200 ] || { echo "sign-in failed"; exit 1; }

# The commands from docs/self-hosting.md, section 6.
dc exec -T db pg_dump -U choreboard -Fc choreboard > "$work/db.dump"
dc exec -T app tar -C /data -cf - . > "$work/media.tar"
dc down -v
dc up -d db
for _ in $(seq 30); do dc exec -T db pg_isready -U choreboard >/dev/null 2>&1 && break; sleep 2; done
dc exec -T db pg_restore -U choreboard -d choreboard --clean --if-exists --no-owner < "$work/db.dump"
dc run --rm -T --entrypoint tar app -C /data -xf - < "$work/media.tar"
dc up -d
wait_health
[ "$(signin)" = 200 ] || { dc logs app; echo "sign-in after restore failed"; exit 1; }
echo "backup and restore: ok"
