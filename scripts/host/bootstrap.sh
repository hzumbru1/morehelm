# Overseeker host bootstrap — macOS/Linux.
#
# Prepares a machine that will run the Overseeker server (or be used for local
# development) with Node: checks Node 24+, installs npm workspace dependencies,
# optionally builds the web bundle and typechecks, and prints the optional
# Open Terminal setup for using this machine as a device host.
#
# Usage:
#   ./scripts/host/bootstrap.sh                # install deps + summary
#   ./scripts/host/bootstrap.sh --build        # also typecheck + build the SPA
#   ./scripts/host/bootstrap.sh --open-terminal # also install Open Terminal
#
# It never edits package.json/lock files (uses `npm ci`) and never enables
# services or opens firewall ports; those stay explicit steps.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Open Terminal is pinned to the installers' version (OPEN_TERMINAL_VERSION
# in scripts/install/install.sh is the source of truth): a device runtime
# holding a shell-equivalent token must not float to whatever PyPI serves.
OPEN_TERMINAL_VERSION="0.18.9"
BUILD=0
INSTALL_OPEN_TERMINAL=0

for arg in "$@"; do
  case "$arg" in
    --build) BUILD=1 ;;
    --open-terminal) INSTALL_OPEN_TERMINAL=1 ;;
    -h|--help)
      sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown argument: $arg (try --help)" >&2
      exit 2
      ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }

cd "$ROOT"

say "Checking Node.js (need 24+)"
if ! command -v node >/dev/null 2>&1; then
  echo "node not found. Install Node 24+ first:" >&2
  echo "  macOS: brew install node@24   (or https://nodejs.org)" >&2
  echo "  Linux: https://nodejs.org/en/download or your distro's nodejs 24 package" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Node $(node -v) is too old; Overseeker needs Node 24+." >&2
  exit 1
fi
node -v
npm -v

if [ ! -f package-lock.json ]; then
  echo "package-lock.json missing — run this from the Overseeker checkout." >&2
  exit 1
fi

say "Installing npm workspace dependencies (npm ci)"
npm ci

if [ "$BUILD" -eq 1 ]; then
  say "Typechecking server + web"
  npm run typecheck
  say "Building the web bundle (apps/web/dist)"
  npm run build -w apps/web
fi

if [ "$INSTALL_OPEN_TERMINAL" -eq 1 ]; then
  say "Installing Open Terminal (device runtime)"
  if command -v uv >/dev/null 2>&1; then
    uv tool install "open-terminal==$OPEN_TERMINAL_VERSION"
  elif command -v pipx >/dev/null 2>&1; then
    pipx install "open-terminal==$OPEN_TERMINAL_VERSION"
  else
    echo "Install 'uv' (https://astral.sh/uv) or 'pipx', then re-run:" >&2
    echo "  uv tool install open-terminal==$OPEN_TERMINAL_VERSION" >&2
    exit 1
  fi
fi

say "Done"
cat <<'EOF'
Next steps:
  1. Start the API:        npm run dev:server          (http://127.0.0.1:8787)
     or production-ish:    npm start -w apps/server
  2. Web UI in dev:        npm run dev:web             (http://127.0.0.1:5173)
     or serve apps/web/dist with the server / a static host.
  3. Durable database:     export DATABASE_URL='postgres://overseeker:overseeker@localhost:5432/overseeker'
     (unset means embedded in-memory PGlite; data is lost on restart)
  4. Device host (optional): OPEN_TERMINAL_API_KEY=<key> open-terminal run --host 127.0.0.1 --port 18080
     (the key goes in the environment, never as a command-line flag)
     then register it in Devices (kind: open-terminal, base URL + token).
See docs/cross-platform.md for Docker, Tailscale, Windows and backup details.
EOF
