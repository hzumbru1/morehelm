#!/bin/sh
# MoreHelm hub update for Docker Compose deployments.
#
#   bash scripts/docker-update.sh [--no-pull] [--skip-health-check]
#
# Run from anywhere; the script finds the checkout from its own path. Steps:
#   1. fast-forward-only `git pull` of the checkout (skipped with --no-pull,
#      and skipped entirely when this is not a git checkout)
#   2. tag the currently running app image as `morehelm:rollback`, so the
#      update can be undone (skipped when no app image exists yet, e.g. a
#      first install)
#   3. `docker compose pull postgres` (only postgres comes from a registry;
#      the app image is built locally, so pulling it would fail)
#   4. `docker compose up -d --build`   (rebuilds the app image, recreates the
#      app container; the named pgdata volume is never touched, so accounts,
#      orgs and audit history survive)
#   5. poll GET /health until the hub answers (120 s budget, skipped with
#      --skip-health-check). If the updated hub never becomes healthy and a
#      rollback image was saved, restore it (`docker tag morehelm:rollback
#      morehelm:local`, then `up -d --no-build`) and poll again.
#
# Roll back by hand at any time with:
#   docker tag morehelm:rollback morehelm:local
#   docker compose up -d --no-build
#
# Never runs `docker compose down -v` (that would delete the database).
# A failed build leaves the running containers alone: fix the tree and re-run.
# Needs `docker compose` (v2 plugin) or standalone `docker-compose` on PATH.
# Exit codes: 0 ok, 1 usage/tooling error, 2 git pull failed (not fast-forward
# or no upstream — resolve it by hand), 3 compose failed, 4 health check timed
# out (and no rollback was available, or the rollback is unhealthy too),
# 5 the update was unhealthy and the saved rollback image is serving again.
set -eu

NO_PULL=0
SKIP_HEALTH=0
for arg in "$@"; do
  case "$arg" in
    --no-pull) NO_PULL=1 ;;
    --skip-health-check) SKIP_HEALTH=1 ;;
    -h|--help)
      echo "Usage: bash scripts/docker-update.sh [--no-pull] [--skip-health-check]"
      exit 0 ;;
    *) echo "docker-update: unknown argument: $arg" >&2; exit 1 ;;
  esac
done

# The checkout root is the parent of this script's directory (scripts/..).
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
APP_DIR=$(dirname "$SCRIPT_DIR")
cd "$APP_DIR"

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  echo "docker-update: neither 'docker compose' nor 'docker-compose' is available." >&2
  echo "  Install Docker + Compose, or on macOS link the standalone binary:" >&2
  echo "  mkdir -p ~/.docker/cli-plugins && ln -s \"\$(which docker-compose)\" ~/.docker/cli-plugins/docker-compose" >&2
  exit 1
fi

if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [ "$NO_PULL" -eq 0 ]; then
  echo "==> git pull --ff-only"
  if ! git pull --ff-only; then
    echo "docker-update: git pull failed (not fast-forward, no upstream, or" >&2
    echo "  network/credential error). Resolve it by hand (merge/rebase, or re-run" >&2
    echo "  with --no-pull after pulling yourself), then re-run this script." >&2
    exit 2
  fi
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "==> skipping git pull (--no-pull)"
else
  echo "==> not a git checkout; skipping pull (updating the image from this tree)"
fi

# The project name decides which volumes Compose uses, so under the new name an
# existing database would look gone. Stop before that happens.
if ! grep -qs '^COMPOSE_PROJECT_NAME=' .env && docker volume inspect overseeker_pgdata >/dev/null 2>&1 && ! docker volume inspect morehelm_pgdata >/dev/null 2>&1; then
  echo "docker-update: your data is in the volume of Overseeker, the earlier name of" >&2
  echo "  MoreHelm. Follow docs/renamed-from-overseeker.md first, so it is not left behind." >&2
  exit 1
fi

if [ ! -f .env ]; then
  echo "docker-update: no .env next to docker-compose.yml — POSTGRES_PASSWORD and" >&2
  echo "  INSTANCE_SECRET_KEY are required. Copy .env.example to .env and fill them in." >&2
  exit 1
fi

# Host port from .env (MOREHELM_PORT) or the 8787 default; tolerate spaces,
# quotes and trailing comments in the .env line.
PORT=$(sed -n 's/^MOREHELM_PORT[[:space:]]*=[[:space:]]*//p' .env | tail -n 1 | tr -d '"' | sed 's/[[:space:]]*#.*//' | tr -d '[:space:]')
PORT=${PORT:-8787}
# Built-in TLS: the hub serves HTTPS on the same port, so poll it over HTTPS
# (-k: the local self-signed cert is not verifiable from the host script;
# this is a liveness poll only). TLS counts as on when TLS_ENABLED is truthy
# or both TLS files are set, matching the server.
env_val() { sed -n "s/^$1[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 | tr -d '"' | sed 's/[[:space:]]*#.*//' | tr -d '[:space:]'; }
SCHEME=http
CURL_TLS=""
if [ "$(env_val TLS_ENABLED)" = "1" ] || [ "$(env_val TLS_ENABLED)" = "true" ] || { [ -n "$(env_val TLS_CERT_FILE)" ] && [ -n "$(env_val TLS_KEY_FILE)" ]; }; then
  SCHEME=https
  CURL_TLS="-k"
fi

# Poll GET /health for up to 120 s; returns 0 once the hub answers.
wait_for_health() {
  echo "==> waiting for GET /health on $SCHEME://127.0.0.1:$PORT (120 s budget)"
  i=0
  while [ "$i" -lt 120 ]; do
    if curl $CURL_TLS -fsS "$SCHEME://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 2))
    sleep 2
  done
  return 1
}

# Save the outgoing app image as the rollback point BEFORE anything
# replaces it. Prefer the image the running app container uses;
# fall back to the locally built image tag. On a first install neither
# exists yet and there is nothing to roll back to.
ROLLBACK_TAG=morehelm:rollback
ROLLBACK_SAVED=0
if command -v docker >/dev/null 2>&1; then
  APP_IMAGE=""
  APP_CONTAINER=$($COMPOSE ps -q app 2>/dev/null || true)
  if [ -n "$APP_CONTAINER" ]; then
    APP_IMAGE=$(docker inspect --format '{{.Image}}' "$APP_CONTAINER" 2>/dev/null || true)
  fi
  if [ -z "$APP_IMAGE" ] && docker image inspect morehelm:local >/dev/null 2>&1; then
    APP_IMAGE=morehelm:local
  fi
  if [ -n "$APP_IMAGE" ]; then
    docker tag "$APP_IMAGE" "$ROLLBACK_TAG" || {
      echo "docker-update: could not tag the current app image as $ROLLBACK_TAG;" >&2
      echo "  aborting before the update so the running version is kept." >&2
      exit 3
    }
    ROLLBACK_SAVED=1
    echo "==> rollback point saved: $ROLLBACK_TAG (was $APP_IMAGE)"
    echo "    roll back by hand: docker tag $ROLLBACK_TAG morehelm:local && $COMPOSE up -d --no-build"
  fi
fi
if [ "$ROLLBACK_SAVED" -eq 0 ]; then
  echo "==> no existing app image found; no rollback point saved (first install?)"
fi

echo "==> $COMPOSE pull postgres"
$COMPOSE pull postgres || { echo "docker-update: compose pull failed." >&2; exit 3; }

echo "==> $COMPOSE up -d --build"
$COMPOSE up -d --build || { echo "docker-update: compose up failed." >&2; exit 3; }

if [ "$SKIP_HEALTH" -eq 1 ]; then
  echo "docker-update: done (health check skipped)."
  exit 0
fi

if wait_for_health; then
  echo "docker-update: hub healthy at $SCHEME://127.0.0.1:$PORT/health"
  exit 0
fi

# The updated hub never became healthy: restore the pre-update image if
# one was saved and give it the same health budget.
if [ "$ROLLBACK_SAVED" -eq 1 ]; then
  echo "docker-update: the updated hub did not become healthy; rolling back to $ROLLBACK_TAG." >&2
  docker tag "$ROLLBACK_TAG" morehelm:local || {
    echo "docker-update: rollback failed while restoring the image tag." >&2
    exit 4
  }
  $COMPOSE up -d --no-build || {
    echo "docker-update: rollback failed while restarting the app container." >&2
    exit 4
  }
  if wait_for_health; then
    echo "docker-update: rollback complete — the previous image is healthy at $SCHEME://127.0.0.1:$PORT/health." >&2
    echo "  The checkout remains at the new revision: fix forward or revert it, then re-run this script." >&2
    exit 5
  fi
  echo "docker-update: the rollback image did not become healthy either." >&2
fi
echo "docker-update: hub did not become healthy within 120 s." >&2
echo "  Check '$COMPOSE ps' and '$COMPOSE logs app'." >&2
exit 4
