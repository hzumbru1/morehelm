#!/bin/sh
# Add an isolated OpenChamber user: one container, one UI password, one
# Tailscale HTTPS port. Data lives in per-user Docker volumes.
set -eu
NAME=${1:-}
if [ -z "$NAME" ]; then echo "usage: $0 <name>" >&2; exit 2; fi
case "$NAME" in *[!a-z0-9-]*) echo "name must be lowercase letters, digits, hyphens" >&2; exit 2;; esac

ROOT=${OPENCHAMBER_PREFIX:-$HOME/.openchamber}
USERS="$ROOT/users"; mkdir -p "$USERS"; chmod 700 "$ROOT" "$USERS"
IMAGE=${OPENCHAMBER_IMAGE:-ghcr.io/openchamber/openchamber:latest}
TS="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
[ -x "$TS" ] || TS=$(command -v tailscale || true)
if [ -z "$TS" ]; then echo "Tailscale CLI not found; install/sign in to Tailscale." >&2; exit 1; fi
if docker ps -a --format '{{.Names}}' | grep -qx "openchamber-$NAME"; then
  echo "openchamber-$NAME already exists" >&2; exit 1
fi

# Pick the next free loopback HTTP port (3001+) and HTTPS port (8444+).
PORT=3001
while docker ps --format '{{.Ports}}' | grep -q "127.0.0.1:$PORT->"; do PORT=$((PORT+1)); done
HTTPS_PORT=8444
while "$TS" serve status 2>/dev/null | grep -q ":$HTTPS_PORT "; do HTTPS_PORT=$((HTTPS_PORT+1)); done

PW=$(openssl rand -base64 24 | tr -d '\n')
docker run -d --name "openchamber-$NAME" \
  -p "127.0.0.1:$PORT:3000" \
  -e OPENCHAMBER_UI_PASSWORD="$PW" \
  -v "openchamber-$NAME-config:/home/openchamber/.config" \
  -v "openchamber-$NAME-data:/home/openchamber/.local" \
  -v "openchamber-$NAME-ssh:/home/openchamber/.ssh" \
  -v "openchamber-$NAME-workspaces:/home/openchamber/workspaces" \
  "$IMAGE" >/dev/null
"$TS" serve --bg --https="$HTTPS_PORT" "$PORT" >/dev/null

HOST=$("$TS" status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
URL="https://$HOST:$HTTPS_PORT/"
cat > "$USERS/$NAME.env" <<ENV
OPENCHAMBER_USER=$NAME
OPENCHAMBER_URL=$URL
OPENCHAMBER_PASSWORD=$PW
OPENCHAMBER_CONTAINER=openchamber-$NAME
OPENCHAMBER_HTTP_PORT=$PORT
OPENCHAMBER_HTTPS_PORT=$HTTPS_PORT
ENV
chmod 600 "$USERS/$NAME.env"
echo "user:      $NAME"
echo "url:       $URL"
echo "password:  $PW"
echo "container: openchamber-$NAME"
echo "credentials saved to $USERS/$NAME.env"
