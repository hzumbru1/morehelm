#!/usr/bin/env bash
# Generate a self-signed certificate for Overseeker's built-in TLS.
#
#   scripts/generate-local-cert.sh --out ~/.overseeker/tls \
#       --host hub.example.ts.net --host 100.64.0.1
#
# Writes <out>/fullchain.pem (certificate) and <out>/privkey.pem (private
# key, mode 0600), then prints the certificate's SHA-256 fingerprint — the
# same fingerprint the hub logs at startup. Compare the two before trusting
# the certificate anywhere (see docs/tls-and-csrf.md). Refuses to overwrite
# existing files unless --force is given.
#
# The certificate is valid for 825 days (the longest macOS/iOS trust) and
# carries every --host value as a subjectAltName (DNS name or IP), plus
# localhost/127.0.0.1 so loopback keeps working. A self-signed certificate is
# NOT a substitute for a publicly trusted one: browsers and the desktop shell
# will warn until the certificate is explicitly trusted on each client.
# Prefer `tailscale serve` (which terminates TLS with a trusted Tailscale
# certificate) when it is available; use this only for direct access.
#
# Requires: openssl (macOS ships LibreSSL's openssl; Linux ships OpenSSL).
# The key is never printed or logged.
set -euo pipefail

OUT_DIR=""
FORCE=0
HOSTS=()

usage() {
  cat <<'EOF'
Usage: scripts/generate-local-cert.sh --out DIR [--host NAME-OR-IP ...] [--force]

  --out DIR    Directory to write fullchain.pem + privkey.pem into (created if needed)
  --host H     DNS name or IP to include as a subjectAltName (repeatable;
               defaults: localhost, 127.0.0.1). Include the hub's Tailscale
               hostname (e.g. hub.example.ts.net) and tailnet IP when the hub
               is reached that way.
  --force      Overwrite existing fullchain.pem / privkey.pem in --out.
EOF
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage 1; OUT_DIR="$2"; shift 2 ;;
    --out=*) OUT_DIR="${1#--out=}"; shift ;;
    --host) [ $# -ge 2 ] || usage 1; HOSTS+=("$2"); shift 2 ;;
    --host=*) HOSTS+=("${1#--host=}"); shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage 1 ;;
  esac
done

[ -n "$OUT_DIR" ] || { echo "--out is required" >&2; usage 1; }
command -v openssl >/dev/null 2>&1 || { echo "openssl is required (not found in PATH)" >&2; exit 1; }

CERT_FILE="$OUT_DIR/fullchain.pem"
KEY_FILE="$OUT_DIR/privkey.pem"
if [ "$FORCE" -eq 0 ] && { [ -e "$CERT_FILE" ] || [ -e "$KEY_FILE" ]; }; then
  echo "refusing to overwrite existing certificate/key in $OUT_DIR (pass --force)" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

# Build the SAN list: every --host value (DNS or IP), always plus loopback.
# (The length check first: `${HOSTS[@]}` under `set -u` fails on an empty
# array in the bash 3.2 macOS still ships.)
SAN_ENTRIES=()
if [ "${#HOSTS[@]}" -gt 0 ]; then
  for host in "${HOSTS[@]}"; do
    case "$host" in
      # IPv6 contains a colon; IPv4 is four dot-separated numeric groups.
      # (A plain `*.*.*.*` glob would also match dotted DNS names.)
      *:*|[0-9]*.[0-9]*.[0-9]*.[0-9]*) SAN_ENTRIES+=("IP:$host") ;;
      *) SAN_ENTRIES+=("DNS:$host") ;;
    esac
  done
fi
SAN_ENTRIES+=("DNS:localhost" "IP:127.0.0.1")
SAN="$(IFS=,; printf '%s' "${SAN_ENTRIES[*]}")"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
cat > "$TMP_DIR/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = overseeker-local
[v3]
subjectAltName = $SAN
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
EOF

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$TMP_DIR/privkey.pem" -out "$TMP_DIR/fullchain.pem" \
  -days 825 -config "$TMP_DIR/openssl.cnf" -extensions v3 >/dev/null 2>&1

install -m 0600 "$TMP_DIR/privkey.pem" "$KEY_FILE"
install -m 0644 "$TMP_DIR/fullchain.pem" "$CERT_FILE"

echo "wrote $CERT_FILE"
echo "wrote $KEY_FILE (mode 0600)"
echo "SHA-256 fingerprint:"
openssl x509 -in "$CERT_FILE" -noout -fingerprint -sha256
cat <<EOF

Next steps (see docs/tls-and-csrf.md):
  1. Point the hub at these files and set PUBLIC_URL to the https:// origin:
       TLS_ENABLED=1
       TLS_CERT_FILE=$CERT_FILE
       TLS_KEY_FILE=$KEY_FILE
       PUBLIC_URL=https://<one of the --host names>:8787
  2. Restart the hub and compare the fingerprint it logs at startup with the
     one above — they must match exactly.
  3. Trust the certificate on each client (browser / desktop shell) before
     first use; never accept a certificate whose fingerprint you have not
     compared.
EOF
