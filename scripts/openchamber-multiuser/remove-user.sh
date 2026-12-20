#!/bin/sh
set -eu
NAME=${1:-}; PURGE=${2:-}
[ -n "$NAME" ] || { echo "usage: $0 <name> [--purge]" >&2; exit 2; }
ROOT=${OPENCHAMBER_PREFIX:-$HOME/.openchamber}; FILE="$ROOT/users/$NAME.env"
[ -f "$FILE" ] || { echo "unknown user: $NAME" >&2; exit 1; }
. "$FILE"
TS="/Applications/Tailscale.app/Contents/MacOS/Tailscale"; [ -x "$TS" ] || TS=$(command -v tailscale || true)
if [ -n "$TS" ]; then "$TS" serve --https="$OPENCHAMBER_HTTPS_PORT" off >/dev/null 2>&1 || true; fi
docker rm -f "$OPENCHAMBER_CONTAINER" >/dev/null 2>&1 || true
if [ "$PURGE" = "--purge" ]; then
  docker volume rm "openchamber-$NAME-config" "openchamber-$NAME-data" "openchamber-$NAME-ssh" "openchamber-$NAME-workspaces" >/dev/null 2>&1 || true
fi
rm -f "$FILE"
echo "removed $NAME (data volumes kept unless --purge was passed)"
