#!/bin/sh
set -eu
ROOT=${OPENCHAMBER_PREFIX:-$HOME/.openchamber}; USERS="$ROOT/users"
[ -d "$USERS" ] || { echo "no users"; exit 0; }
for f in "$USERS"/*.env; do
  [ -f "$f" ] || continue
  . "$f"
  printf '%-16s %-45s %s\n' "$OPENCHAMBER_USER" "$OPENCHAMBER_URL" "$(docker inspect -f '{{.State.Status}}' "$OPENCHAMBER_CONTAINER" 2>/dev/null || echo missing)"
done
