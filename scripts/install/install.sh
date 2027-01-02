#!/usr/bin/env bash
#
# MoreHelm one-command installer — macOS and Linux.
#
# Installs a complete MoreHelm machine without sudo, entirely under a
# per-user prefix (default ~/.morehelm):
#
#   --mode hub (default)
#     MoreHelm server (hub) + Open Terminal, on this machine:
#       * Node.js >= 24.9 — downloads the official Node 24.22.3 tarball
#         (SHA-256 verified) into <prefix>/node when no suitable Node exists;
#       * the MoreHelm repository at <prefix>/src, cloned/updated with git
#         (legacy checkouts with the app at <prefix>/src/morehelm are also
#         supported);
#       * npm ci + the web bundle build (src/apps/web/dist);
#       * uv + Open Terminal (the device runtime), an API key, launchers;
#       * launchd user agents (macOS) or systemd --user units (Linux) for
#         Open Terminal and the MoreHelm server.
#
#   --mode node
#     Device host only: uv + Open Terminal + its service. No MoreHelm
#     server, no source checkout, no Node.js. Prints the device URL and token
#     to add to an existing hub. This is the mode the hub's pairing wizard
#     pipes over curl, and it works on a bare machine because the hub named
#     by --hub also serves the launchd/systemd service templates, which are
#     the only repo files a node install needs (see ensure_templates).
#
# Usage:
#   scripts/install/install.sh [--mode hub|node] [--prefix DIR] [options]
#
# Examples:
#   scripts/install/install.sh                    # full hub install on this machine
#   scripts/install/install.sh --mode node        # device host only
#   scripts/install/install.sh --dry-run          # print every action, change nothing
#   MOREHELM_PREFIX=/srv/me/morehelm scripts/install/install.sh
#
# The installer is idempotent (re-run it to repair or reconfigure), non-destructive
# (existing files are backed up before replacement; it never deletes the
# prefix, never uses sudo, and never starts or stops services it does not own),
# and it does not install or configure Tailscale. Use scripts/update/ for a
# production update with backup/rollback. See scripts/install/README.md for the
# layout, service commands, upgrades and uninstall.
#
set -euo pipefail

# --------------------------------------------------------------------------
# Constants (override the ones that make sense via environment/flags)
# --------------------------------------------------------------------------
INSTALLER_VERSION="0.1.3"
DEFAULT_REPO="hzumbru1/morehelm"
DEFAULT_BRANCH="main"
NODE_BUNDLE_VERSION="24.22.3"
NODE_MIN_VERSION="24.9.0"
# Open Terminal is pinned: the device runtime holds a shell-equivalent token,
# so installs must not float to whatever PyPI serves that day. Bump this one
# constant (and the matching one in install.ps1) to move every install.
OPEN_TERMINAL_VERSION="0.18.9"
DEFAULT_HUB_HOST="127.0.0.1"
DEFAULT_HUB_PORT="8787"
DEFAULT_TERMINAL_BIND="127.0.0.1"
DEFAULT_TERMINAL_PORT="18080"
NODE_DIST_URL="https://nodejs.org/dist"
# uv is pinned and checksum-verified exactly like the bundled Node (D-7):
# the bootstrap used to pipe Astral's unversioned install script into sh,
# executing whatever it served that day. Bump this one constant (and the
# matching one in install.ps1) to move every install.
UV_VERSION="0.13.15"
# OpenCode runs the agent. Pinned like the rest; npm verifies the package's
# integrity hash. Keep it on the 2.x line the hub writes config for, and equal
# to $OpenCodeVersion in install.ps1.
OPENCODE_VERSION="2.6.7"
# The adapters/CLIs that let MoreHelm drive Claude, Codex, and Gemini. Pinned
# like the rest, and equal to the pins in agents.ps1.
CLAUDE_ACP_VERSION="0.120.1"
CODEX_ACP_VERSION="2.18.0"
GEMINI_CLI_VERSION="0.74.1"
UV_DIST_URL="https://github.com/astral-sh/uv/releases/download"
HUB_LABEL="dev.morehelm.server"
TERMINAL_LABEL="dev.morehelm.open-terminal"
HUB_UNIT="morehelm-server.service"
TERMINAL_UNIT="morehelm-open-terminal.service"

# --------------------------------------------------------------------------
# Defaults (flags and MOREHELM_* variables override these)
# --------------------------------------------------------------------------
MODE="hub"
SOURCE_RAW="${MOREHELM_SOURCE:-}"
PREFIX_RAW="${MOREHELM_PREFIX:-$HOME/.morehelm}"
REPO="${MOREHELM_REPO:-$DEFAULT_REPO}"
BRANCH="${MOREHELM_BRANCH:-$DEFAULT_BRANCH}"
HUB_HOST="${MOREHELM_HOST:-$DEFAULT_HUB_HOST}"
HUB_PORT="${MOREHELM_PORT:-$DEFAULT_HUB_PORT}"
PUBLIC_URL="${MOREHELM_PUBLIC_URL:-}"
TERMINAL_BIND="${MOREHELM_TERMINAL_BIND:-$DEFAULT_TERMINAL_BIND}"
TERMINAL_BIND_EXPLICIT=0
if [ -n "${MOREHELM_TERMINAL_BIND:-}" ]; then TERMINAL_BIND_EXPLICIT=1; fi
TERMINAL_PORT="${MOREHELM_TERMINAL_PORT:-$DEFAULT_TERMINAL_PORT}"
DRY_RUN=0
DO_SERVICES=1
BUNDLE_NODE=0
WITH_CODEX=0
WITH_GEMINI=0
NON_INTERACTIVE=0
AUTO_CONNECT_HUB_TERMINAL=1
AUTO_CONNECT_HUB_TERMINAL_EXPLICIT=0
ALLOW_LOCAL_TERMINAL_OPT=""
ALLOW_LOCAL_TERMINAL_EXPLICIT=0
SANDBOX_MODE="${MOREHELM_SANDBOX:-none}"
SANDBOX_BACKEND="${MOREHELM_SANDBOX_BACKEND:-auto}"
SANDBOX_NETWORK="${MOREHELM_SANDBOX_NETWORK:-none}"
SANDBOX_ROOT_RAW="${MOREHELM_SANDBOX_ROOT:-}"
SANDBOX_ROOT=""
SANDBOX_EFFECTIVE_BACKEND="none"
SANDBOX_RUNTIME_BIN=""

# Filled in by resolve_prefix / preflight / ensure_node / sync_source.
OS=""
ARCH=""
PREFIX=""
BIN_DIR=""
ETC_DIR=""
LOG_DIR=""
DATA_DIR=""
CACHE_DIR=""
SRC_DIR=""
APP_DIR=""
NODE_DIR=""
LAUNCHD_DIR=""
SYSTEMD_DIR=""
HUB_ENV_FILE=""
OT_ENV_FILE=""
INSTALL_ENV_FILE=""
SERVER_LAUNCHER=""
TERMINAL_LAUNCHER=""
NODE_CLI_SCRIPT=""
OPENCODE_BIN=""
ACP_AGENTS_JSON=""
CLAUDE_BIN=""
NODE_BIN=""
NODE_BIN_DIR=""
NPM_BIN=""
NODE_VERSION_ACTUAL=""
UV_BIN=""
UV_TOOL_DIR=""
UV_TOOL_BIN_DIR=""
UV_CACHE_DIR=""
API_KEY=""
INSTANCE_SECRET_KEY=""
SETUP_TOKEN=""
SHOW_SETUP_TOKEN=0
PAIR_HUB_URL=""
PAIR_CODE=""
CLAIM_FIELD="code"
JOIN_FILE=""
TRANSPORT="${MOREHELM_TRANSPORT:-auto}"
EFFECTIVE_TRANSPORT="direct"
TUNNEL_DEVICE_ID=""
TUNNEL_TOKEN="${MOREHELM_TUNNEL_TOKEN:-}"
TUNNEL_KEY_FILE=""
TUNNEL_ENV_FILE=""
TUNNEL_CLIENT_SCRIPT=""
CF_ACCESS_CLIENT_ID="${CF_ACCESS_CLIENT_ID:-}"
CF_ACCESS_CLIENT_SECRET="${CF_ACCESS_CLIENT_SECRET:-}"
PAIRED=0
HUB_INSTALL_PREEXISTED=0
HUB_URL=""
OT_CORS_ORIGINS=""
DEVICE_URL=""
DEVICE_HOST=""
SERVICE_PATH=""
TEMPLATE_DIR=""
TEMPLATES_AVAILABLE=0
TEMPLATES_CHECKED=0
HUB_TEMPLATE_PROBLEM=""
LOCAL_TEMPLATE_PROBLEM=""
TEMPLATE_MISMATCH=""
SOURCE_COMMIT=""
SERVICE_WARN=0
TMP_DIR=""

# --------------------------------------------------------------------------
# Logging
# --------------------------------------------------------------------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET="$(printf '\033[0m')"
  C_BOLD="$(printf '\033[1m')"
  C_CYAN="$(printf '\033[36m')"
  C_YELLOW="$(printf '\033[33m')"
  C_RED="$(printf '\033[31m')"
else
  C_RESET=""
  C_BOLD=""
  C_CYAN=""
  C_YELLOW=""
  C_RED=""
fi

step() { printf '\n%s==> %s%s\n' "$C_CYAN$C_BOLD" "$*" "$C_RESET"; }
log() { printf '    %s\n' "$*"; }
ok() { printf '    %s%s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
warn() { printf '    %sWARNING:%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die() {
  printf '\n%sERROR:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2
  exit 1
}
cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "${TMP_DIR:-}" ]; then
    rm -rf -- "$TMP_DIR"
  fi
}

# --------------------------------------------------------------------------
# Quoting and escaping
# --------------------------------------------------------------------------
# Single-quote a value for a POSIX shell (used in generated env files).
shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Escape a value for XML text/attribute content (launchd plist).
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# Escape a value for use inside a quoted systemd unit value ("\\" and "\"").
systemd_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/%/%%/g'
}

# Quote a single ExecStart argument for systemd.
systemd_quote() {
  printf '"%s"' "$(systemd_escape "$1")"
}

assert_no_placeholders() {
  name="$1"
  content="$2"
  if printf '%s' "$content" | grep -Eq '__[A-Za-z0-9_]+__'; then
    die "internal error: the generated $name still contains a template placeholder"
  fi
}

# True when dotted version $1 >= dotted version $2.
version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    na = split(a, x, "."); nb = split(b, y, ".")
    n = (na > nb) ? na : nb
    for (i = 1; i <= n; i++) {
      xi = (i <= na) ? x[i] + 0 : 0
      yi = (i <= nb) ? y[i] + 0 : 0
      if (xi > yi) exit 0
      if (xi < yi) exit 1
    }
    exit 0
  }'
}

# --------------------------------------------------------------------------
# Command / file helpers (dry-run aware)
# --------------------------------------------------------------------------
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] $*"
    return 0
  fi
  log "+ $*"
  "$@"
}

run_in() {
  dir="$1"
  shift
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] (cd $(shq "$dir") && $*)"
    return 0
  fi
  log "+ (cd $dir && $*)"
  ( cd "$dir" && "$@" )
}

ensure_dir() {
  dir="$1"
  mode="$2"
  if [ -d "$dir" ]; then
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] mkdir -p $dir (mode $mode)"
    return 0
  fi
  mkdir -p "$dir"
  chmod "$mode" "$dir" 2>/dev/null || true
  log "created $dir"
}

# Write $path with the content on stdin. Unchanged files are left alone;
# changed files are backed up first. Never writes in --dry-run mode.
write_file() {
  path="$1"
  mode="$2"
  content="$(cat)"
  dir="$(dirname "$path")"
  if [ -f "$path" ] && [ "$content" = "$(cat "$path")" ]; then
    if [ "$DRY_RUN" -eq 0 ]; then chmod "$mode" "$path" 2>/dev/null || true; fi
    log "unchanged: $path"
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] write $path (mode $mode, $(printf '%s' "$content" | wc -c | tr -d ' ') bytes)"
    if [ -f "$path" ]; then
      log "[dry-run] back up the existing file to $path.bak.<timestamp> first"
    fi
    return 0
  fi
  mkdir -p "$dir"
  if [ -f "$path" ]; then
    backup="$path.bak.$(date +%Y%m%d-%H%M%S)"
    cp -p "$path" "$backup"
    log "backed up $path -> $backup"
  fi
  tmp="$path.tmp.$$"
  printf '%s\n' "$content" > "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$path"
  log "wrote $path"
}

# Write $path with content given as $3 (used for rendered templates).
put_file() {
  put_path="$1"
  put_mode="$2"
  put_content="$3"
  printf '%s' "$put_content" | write_file "$put_path" "$put_mode"
}

# Decode the limited shell assignment syntax emitted by the installer. This is
# deliberately a parser, not eval/source: $(), backticks, redirects, and other
# shell syntax in a value remain literal characters and are never executed.
decode_env_value() {
  local raw="$1" quote="" ch="" next=""
  local i=0 length=${#raw}
  DECODED_ENV=""
  while [ "$i" -lt "$length" ]; do
    ch="${raw:i:1}"
    if [ "$quote" = "'" ]; then
      if [ "$ch" = "'" ]; then quote=""; else DECODED_ENV="$DECODED_ENV$ch"; fi
    elif [ "$quote" = '"' ]; then
      case "$ch" in
        '"') quote="" ;;
        \\)
          i=$((i + 1))
          [ "$i" -lt "$length" ] || return 1
          next="${raw:i:1}"
          case "$next" in
            '$'|'`'|'"'|\\) DECODED_ENV="$DECODED_ENV$next" ;;
            *) DECODED_ENV="$DECODED_ENV\\$next" ;;
          esac
          ;;
        *) DECODED_ENV="$DECODED_ENV$ch" ;;
      esac
    else
      case "$ch" in
        \'|\") quote="$ch" ;;
        \\)
          i=$((i + 1))
          [ "$i" -lt "$length" ] || return 1
          DECODED_ENV="$DECODED_ENV${raw:i:1}"
          ;;
        [[:space:]]) return 1 ;;
        *) DECODED_ENV="$DECODED_ENV$ch" ;;
      esac
    fi
    i=$((i + 1))
  done
  [ -z "$quote" ]
}

# Read KEY from a shell env file written by this installer (empty when absent).
# Uses a safe non-executing parser (never source / . / eval).
read_env_value() {
  local env_file="$1" env_key="$2" last_val="" line k v
  [ -f "$env_file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      k="${BASH_REMATCH[2]}"
      v="${BASH_REMATCH[3]}"
      if [ "$k" = "$env_key" ]; then
        if decode_env_value "$v"; then
          last_val="$DECODED_ENV"
        else
          last_val=""
        fi
      fi
    fi
  done < "$env_file"
  printf '%s' "$last_val"
}

# Merge KEY=VALUE pairs (already shell-quoted values) into an env file while
# preserving comments and keys this installer does not manage.
merge_env_file() {
  merge_path="$1"
  merge_header="$2"
  shift 2
  if [ "$#" -eq 0 ]; then
    return 0
  fi
  merge_in="$TMP_DIR/env.in.$$"
  if [ -f "$merge_path" ]; then
    cp "$merge_path" "$merge_in"
  else
    printf '%s\n' "$merge_header" > "$merge_in"
  fi
  merge_kv="$TMP_DIR/env.kv.$$"
  : > "$merge_kv"
  for kv in "$@"; do
    printf '%s\n' "$kv" >> "$merge_kv"
  done
  merge_out="$TMP_DIR/env.out.$$"
  awk -v kvfile="$merge_kv" '
    BEGIN {
      while ((getline line < kvfile) > 0) {
        i = index(line, "=")
        if (i < 2) continue
        k = substr(line, 1, i - 1)
        v = substr(line, i + 1)
        n++
        keys[n] = k
        vals[k] = v
      }
      close(kvfile)
    }
    {
      matched = 0
      for (i = 1; i <= n; i++) {
        k = keys[i]
        if (index($0, k "=") == 1) {
          if (!(k in seen)) { print k "=" vals[k]; seen[k] = 1 }
          matched = 1
          break
        }
      }
      if (!matched) print
    }
    END {
      for (i = 1; i <= n; i++) {
        k = keys[i]
        if (!(k in seen)) print k "=" vals[k]
      }
    }
  ' "$merge_in" > "$merge_out"
  put_file "$merge_path" 600 "$(cat "$merge_out")"
}

# --------------------------------------------------------------------------
# Usage and argument parsing
# --------------------------------------------------------------------------
usage() {
  cat <<'USAGE'
MoreHelm installer — macOS and Linux (no sudo, per-user prefix)

Usage:
  install.sh [options]

Modes:
  --mode hub    (default) MoreHelm server + Open Terminal on this machine.
                Installs Node >= 24.9 (downloading the official Node 24.22.3
                tarball into <prefix>/node if no suitable Node exists),
                clones/updates the repository into <prefix>/src with git, runs
                npm ci + the web build, installs uv + open-terminal, generates
                an API key and persistent hub secrets, writes launchers/services,
                and prints a fresh setup token once with first-account steps.
  --mode node   Device host only: uv + Open Terminal + its service. No
                MoreHelm server, no source checkout, no Node.js. Prints the
                device URL and token to add to an existing hub.

Options:
  --prefix DIR          Install prefix (default ~/.morehelm; env MOREHELM_PREFIX)
  --repo OWNER/REPO     MoreHelm source repository (default hzumbru1/morehelm)
  --branch NAME         Branch to clone/update (default main)
  --source DIR          Use a local clone/DIR instead of cloning from GitHub.
                        DIR may be the repository root (containing apps/server)
                        or a legacy checkout containing morehelm/apps/server.
  --host ADDR           Hub bind address (default 127.0.0.1; env MOREHELM_HOST)
  --port PORT           Hub port (default 8787; env MOREHELM_PORT)
  --public-url URL      Hub public URL (e.g. https://host.tailnet.ts.net or https://hub.example.com)
  --hub URL             Hub base URL (node mode). The service templates are
                        fetched from it when they aren't next to this script,
                        which is what makes a piped install work without gh,
                        and with --pair-code this node also pairs with it.
  --join-file PATH      Join with a morehelm-join.json (hub address, enrollment
                        key, optional Cloudflare Access token) instead of
                        --hub and --pair-code (node mode). You are asked to
                        confirm the hub unless --non-interactive is set.
  --pair-code CODE      One-time pairing code from the hub's Devices panel
                        (node mode): after installing, this node registers
                        itself with the hub and appears in Devices — no form
                        entry. Without it, the installer prints a pairing
                        string to paste into the Devices panel instead.
  --terminal-bind ADDR  Open Terminal bind address (default 127.0.0.1)
  --terminal-port PORT  Open Terminal port (default 18080)
  --sandbox MODE        Node sandbox level: none (default, full host — required
                        for local SolidWorks/Autodesk COM), read-only, or
                        workspace (env MOREHELM_SANDBOX)
  --sandbox-backend KIND
                        Sandbox backend: auto (default), container
                        (Docker/Podman), or os-native (macOS Seatbelt / Linux
                        bwrap) (env MOREHELM_SANDBOX_BACKEND)
  --sandbox-network MODE
                        Sandbox outbound network: none (default, macOS Seatbelt
                        loopback-only) or full (filesystem-isolated; required
                        for Container and Linux bwrap). allowlist is rejected
                        until enforced (env MOREHELM_SANDBOX_NETWORK)
  --sandbox-root DIR    Absolute workspace directory to mount when --sandbox is
                        read-only or workspace (must not be / or $HOME;
                        env MOREHELM_SANDBOX_ROOT)
  --allow-local-terminal
                        Enable direct hub-host local devices (MOREHELM_ALLOW_LOCAL_TERMINAL=1,
                        trusted single-user hub only)
  --no-auto-connect-terminal
                        Skip writing hub Open Terminal auto-connect settings into hub.env
  --non-interactive     Do not prompt for interactive hub setup choices (use safe defaults)
  --bundle-node         Always install Node 24.22.3 into <prefix>/node
  --with-codex          Set up Codex although its program is not installed (~400 MB)
  --with-gemini         Install pinned Google Gemini CLI (@google/gemini-cli) for ACP
  --no-services         Write files but do not load/start launchd/systemd units
  --dry-run             Print every action without changing anything
  --version             Print the installer version
  -h, --help            Show this help

Environment:
  MOREHELM_PREFIX, MOREHELM_REPO, MOREHELM_BRANCH, MOREHELM_SOURCE, MOREHELM_HOST,
  MOREHELM_PORT, MOREHELM_PUBLIC_URL, MOREHELM_TERMINAL_BIND,
  MOREHELM_TERMINAL_PORT, MOREHELM_SANDBOX, MOREHELM_SANDBOX_BACKEND,
  MOREHELM_SANDBOX_NETWORK, MOREHELM_SANDBOX_ROOT

The installer never runs sudo and never installs or configures Tailscale.
See scripts/install/README.md for paths, service management and uninstall.
USAGE
}

# One string value from the flat JSON in a join file. Every caller validates the result.
join_field() {
  tr -d '\r\n' < "$JOIN_FILE" | sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\([^"\\]*\)".*/\1/p'
}

# --join-file: the hub address, enrollment key and optional Cloudflare Access
# token come from a file, so none of them appear on a command line. A join file
# decides which hub controls this computer, so the address is checked and shown.
load_join_file() {
  local hub key host cf_id cf_secret answer=""
  [ "$MODE" = "node" ] || die "--join-file only applies to --mode node"
  [ -z "$PAIR_CODE" ] || die "use either --join-file or --pair-code, not both"
  [ -f "$JOIN_FILE" ] || die "join file not found: $JOIN_FILE"
  tr -d '\r\n' < "$JOIN_FILE" | grep -Eq '"version"[[:space:]]*:[[:space:]]*1[[:space:]]*[,}]' || die "$JOIN_FILE is not a MoreHelm join file (version 1)"
  hub="$(join_field hubUrl)"
  key="$(join_field enrollmentKey)"
  printf '%s' "$key" | grep -Eq '^mhe_[A-Za-z0-9_-]{43}$' || die "the join file has no valid enrollment key"
  printf '%s' "$hub" | grep -Eq '^https?://(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:[0-9]+)?/?$' || die "the join file has no valid hub address"
  hub="${hub%/}"
  case "$hub" in
    http://*)
      host="${hub#http://}"
      host="${host%:*}"
      printf '%s' "$host" | grep -Eq '^(localhost|127\.0\.0\.1|\[::1\]|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|[A-Za-z0-9.-]+\.ts\.net)$' || die "the join file's hub must use https:// (plain http is only for this computer or a Tailscale address)"
      ;;
  esac
  [ -z "$PAIR_HUB_URL" ] || [ "${PAIR_HUB_URL%/}" = "$hub" ] || die "--hub differs from the hub in the join file"
  cf_id="$(join_field cfAccessClientId)"
  cf_secret="$(join_field cfAccessClientSecret)"
  if [ -n "$cf_id" ] && [ -n "$cf_secret" ]; then
    CF_ACCESS_CLIENT_ID="$cf_id"
    CF_ACCESS_CLIENT_SECRET="$cf_secret"
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
    printf 'Join this computer to %s? Whoever runs that hub can run commands here. [y/N] ' "$hub" >&2
    { read -r answer </dev/tty; } 2>/dev/null || die "cannot ask for confirmation here; check the hub address above, then add --non-interactive"
    case "$answer" in
      y|Y|yes|YES) ;;
      *) die "not joining" ;;
    esac
  fi
  PAIR_HUB_URL="$hub"
  PAIR_CODE="$key"
  CLAIM_FIELD="enrollmentKey"
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "$2" ] || [ "${2#-}" != "$2" ]; then
    die "option $1 needs a value (try --help)"
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --mode)
        need_value "$1" "${2:-}"
        MODE="$2"
        shift 2
        ;;
      --mode=*)
        MODE="${1#--mode=}"
        shift
        ;;
      --prefix)
        need_value "$1" "${2:-}"
        PREFIX_RAW="$2"
        shift 2
        ;;
      --prefix=*)
        PREFIX_RAW="${1#--prefix=}"
        shift
        ;;
      --repo)
        need_value "$1" "${2:-}"
        REPO="$2"
        shift 2
        ;;
      --repo=*)
        REPO="${1#--repo=}"
        shift
        ;;
      --branch)
        need_value "$1" "${2:-}"
        BRANCH="$2"
        shift 2
        ;;
      --branch=*)
        BRANCH="${1#--branch=}"
        shift
        ;;
      --source)
        need_value "$1" "${2:-}"
        SOURCE_RAW="$2"
        shift 2
        ;;
      --source=*)
        SOURCE_RAW="${1#--source=}"
        shift
        ;;
      --host)
        need_value "$1" "${2:-}"
        HUB_HOST="$2"
        shift 2
        ;;
      --host=*)
        HUB_HOST="${1#--host=}"
        shift
        ;;
      --port)
        need_value "$1" "${2:-}"
        HUB_PORT="$2"
        shift 2
        ;;
      --port=*)
        HUB_PORT="${1#--port=}"
        shift
        ;;
      --public-url)
        need_value "$1" "${2:-}"
        PUBLIC_URL="$2"
        shift 2
        ;;
      --public-url=*)
        PUBLIC_URL="${1#--public-url=}"
        shift
        ;;
      --hub)
        need_value "$1" "${2:-}"
        PAIR_HUB_URL="$2"
        shift 2
        ;;
      --hub=*)
        PAIR_HUB_URL="${1#--hub=}"
        shift
        ;;
      --pair-code)
        need_value "$1" "${2:-}"
        PAIR_CODE="$2"
        shift 2
        ;;
      --join-file)
        need_value "$1" "${2:-}"
        JOIN_FILE="$2"
        shift 2
        ;;
      --join-file=*)
        JOIN_FILE="${1#--join-file=}"
        shift
        ;;
      --pair-code=*)
        PAIR_CODE="${1#--pair-code=}"
        shift
        ;;
      --transport)
        need_value "$1" "${2:-}"
        TRANSPORT="$2"
        shift 2
        ;;
      --transport=*)
        TRANSPORT="${1#--transport=}"
        shift
        ;;
      --device-id)
        need_value "$1" "${2:-}"
        TUNNEL_DEVICE_ID="$2"
        shift 2
        ;;
      --device-id=*)
        TUNNEL_DEVICE_ID="${1#--device-id=}"
        shift
        ;;
      --tunnel-token|--tunnel-token=*)
        die "--tunnel-token is not accepted: other programs on this computer can read command-line arguments. Set the MOREHELM_TUNNEL_TOKEN environment variable instead."
        ;;
      --terminal-bind)
        need_value "$1" "${2:-}"
        TERMINAL_BIND="$2"
        TERMINAL_BIND_EXPLICIT=1
        shift 2
        ;;
      --terminal-bind=*)
        TERMINAL_BIND="${1#--terminal-bind=}"
        TERMINAL_BIND_EXPLICIT=1
        shift
        ;;
      --terminal-port)
        need_value "$1" "${2:-}"
        TERMINAL_PORT="$2"
        shift 2
        ;;
      --terminal-port=*)
        TERMINAL_PORT="${1#--terminal-port=}"
        shift
        ;;
      --sandbox)
        need_value "$1" "${2:-}"
        SANDBOX_MODE="$2"
        shift 2
        ;;
      --sandbox=*)
        SANDBOX_MODE="${1#--sandbox=}"
        shift
        ;;
      --sandbox-backend)
        need_value "$1" "${2:-}"
        SANDBOX_BACKEND="$2"
        shift 2
        ;;
      --sandbox-backend=*)
        SANDBOX_BACKEND="${1#--sandbox-backend=}"
        shift
        ;;
      --sandbox-network)
        need_value "$1" "${2:-}"
        SANDBOX_NETWORK="$2"
        shift 2
        ;;
      --sandbox-network=*)
        SANDBOX_NETWORK="${1#--sandbox-network=}"
        shift
        ;;
      --sandbox-root)
        need_value "$1" "${2:-}"
        SANDBOX_ROOT_RAW="$2"
        shift 2
        ;;
      --sandbox-root=*)
        SANDBOX_ROOT_RAW="${1#--sandbox-root=}"
        shift
        ;;
      --allow-local-terminal)
        ALLOW_LOCAL_TERMINAL_OPT="1"
        ALLOW_LOCAL_TERMINAL_EXPLICIT=1
        shift
        ;;
      --no-auto-connect-terminal)
        AUTO_CONNECT_HUB_TERMINAL=0
        AUTO_CONNECT_HUB_TERMINAL_EXPLICIT=1
        shift
        ;;
      --non-interactive)
        NON_INTERACTIVE=1
        shift
        ;;
      --with-codex)
        WITH_CODEX=1
        shift
        ;;
      --with-gemini)
        WITH_GEMINI=1
        shift
        ;;
      --bundle-node)
        BUNDLE_NODE=1
        shift
        ;;
      --no-services)
        DO_SERVICES=0
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --version)
        printf 'morehelm-installer %s\n' "$INSTALLER_VERSION"
        exit 0
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        printf 'unknown option: %s\n\n' "$1" >&2
        usage >&2
        exit 2
        ;;
    esac
  done
}

validate_args() {
  case "$MODE" in
    hub|node) ;;
    *) die "invalid --mode '$MODE' (expected 'hub' or 'node')" ;;
  esac
  case "$TRANSPORT" in
    auto|tunnel|direct) ;;
    *) die "invalid --transport '$TRANSPORT' (expected 'auto', 'tunnel', or 'direct')" ;;
  esac
  if [ -n "$TUNNEL_DEVICE_ID" ] || [ -n "$TUNNEL_TOKEN" ]; then
    [ "$MODE" = "node" ] || die "--device-id and --tunnel-token only apply to --mode node"
    [ -n "$TUNNEL_DEVICE_ID" ] && [ -n "$TUNNEL_TOKEN" ] && [ -n "$PAIR_HUB_URL" ] || \
      die "--device-id and --tunnel-token must be passed together with --hub <hub base URL>"
  fi
  [ -z "$JOIN_FILE" ] || load_join_file
  if [ -n "$PAIR_CODE" ]; then
    [ "$MODE" = "node" ] || die "--pair-code only applies to --mode node"
    [ -n "$PAIR_HUB_URL" ] || die "--pair-code needs --hub <hub base URL>"
  fi
  if [ -n "$PAIR_HUB_URL" ]; then
    case "$PAIR_HUB_URL" in
      http://*|https://*) ;;
      *) die "--hub must start with http:// or https://" ;;
    esac
    # A base URL and nothing else. The hub URL gets printed all through this
    # install -- warnings, the template fetch, the pairing claim, the summary
    # -- so credentials or a query string in it would end up in terminal
    # scrollback and whatever log captured the run. Refusing them is cheaper
    # and more honest than redacting at every print site, and the messages
    # here deliberately don't echo the URL back.
    case "$PAIR_HUB_URL" in
      *'?'*|*'#'*) die "--hub must be the hub's base URL only, without a query string or fragment (for example https://hub.example.com)" ;;
    esac
    pair_url_authority="${PAIR_HUB_URL#*://}"
    pair_url_authority="${pair_url_authority%%/*}"
    case "$pair_url_authority" in
      *'@'*) die "--hub must not contain credentials; the pairing code is what authenticates this machine, and the hub URL gets printed during the install" ;;
      '') die "--hub needs a host (for example https://hub.example.com)" ;;
    esac
    PAIR_HUB_URL="${PAIR_HUB_URL%/}"
    # Plain http gets a warning whether or not a pairing code rides along.
    # With a code, the code and this device's token cross the network in the
    # clear; without one, the service templates still do, and a tampered
    # template decides what the installed service runs.
    case "$PAIR_HUB_URL" in
      http://*)
        # An IPv6 literal keeps its brackets; cutting at the first colon
        # would leave "[" and warn about a loopback hub.
        case "$pair_url_authority" in
          '['*) pair_url_host="${pair_url_authority%%]*}]" ;;
          *) pair_url_host="${pair_url_authority%%:*}" ;;
        esac
        case "$pair_url_host" in
          127.0.0.1|localhost|::1|'[::1]') ;;
          *)
            if [ -n "$PAIR_CODE" ]; then
              warn "--hub $PAIR_HUB_URL is plain http:// to a non-local host: the pairing code and this device's API token will be sent unencrypted, and the service templates will be downloaded the same way. Use an https:// hub URL (for example a Tailscale Serve or Cloudflare Tunnel URL) unless this network is trusted."
            else
              warn "--hub $PAIR_HUB_URL is plain http:// to a non-local host: the service templates will be downloaded unencrypted, and a tampered template decides what the installed service runs. Use an https:// hub URL (for example a Tailscale Serve or Cloudflare Tunnel URL) unless this network is trusted."
            fi
            ;;
        esac
        ;;
    esac
  fi
  case "$HUB_PORT" in
    ''|*[!0-9]*) die "--port must be a whole number, got '$HUB_PORT'" ;;
  esac
  if [ "$HUB_PORT" -lt 1 ] || [ "$HUB_PORT" -gt 65535 ]; then
    die "--port must be between 1 and 65535"
  fi
  case "$TERMINAL_PORT" in
    ''|*[!0-9]*) die "--terminal-port must be a whole number, got '$TERMINAL_PORT'" ;;
  esac
  if [ "$TERMINAL_PORT" -lt 1 ] || [ "$TERMINAL_PORT" -gt 65535 ]; then
    die "--terminal-port must be between 1 and 65535"
  fi
  case "$REPO" in
    */*) ;;
    *) die "--repo must look like OWNER/REPO, got '$REPO'" ;;
  esac
  if [ -z "$BRANCH" ]; then die "--branch must not be empty"; fi
  if [ -n "$PUBLIC_URL" ]; then
    case "$PUBLIC_URL" in
      http://*|https://*) ;;
      *) die "--public-url must start with http:// or https://" ;;
    esac
    PUBLIC_URL="${PUBLIC_URL%/}"
  fi
  if [ -z "${PREFIX_RAW:-}" ]; then
    PREFIX_RAW="$HOME/.morehelm"
  fi
  case "$SANDBOX_MODE" in
    none|read-only|workspace) ;;
    *) die "invalid --sandbox '$SANDBOX_MODE' (expected 'none', 'read-only', or 'workspace')" ;;
  esac
  case "$SANDBOX_BACKEND" in
    auto|container|os-native) ;;
    *) die "invalid --sandbox-backend '$SANDBOX_BACKEND' (expected 'auto', 'container', or 'os-native')" ;;
  esac
  case "$SANDBOX_NETWORK" in
    none|full) ;;
    allowlist)
      die "Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated)."
      ;;
    *) die "invalid --sandbox-network '$SANDBOX_NETWORK' (expected 'none' or 'full')" ;;
  esac
  if [ "$SANDBOX_MODE" != "none" ]; then
    validate_sandbox_root_path "$SANDBOX_ROOT_RAW"
  elif [ -n "$SANDBOX_ROOT_RAW" ]; then
    validate_sandbox_root_path "$SANDBOX_ROOT_RAW"
  fi
}

check_sandbox_root_not_root_or_home() {
  csr_norm="$1"
  csr_orig="$2"
  csr_lower="$(printf '%s' "$csr_norm" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "$csr_lower" in
    "/"|"/root"|"/users"|"/home")
      die "refusing to mount '$csr_orig' as --sandbox-root; choose a dedicated workspace subdirectory"
      ;;
    "/users/"*|"/home/"*)
      csr_rest="${csr_lower#/users/}"
      if [ "$csr_rest" = "$csr_lower" ]; then
        csr_rest="${csr_lower#/home/}"
      fi
      case "$csr_rest" in
        */*) ;;
        *) die "refusing to mount bare home directory '$csr_orig' as --sandbox-root; choose a dedicated workspace subdirectory" ;;
      esac
      ;;
  esac
  if [ -n "${HOME:-}" ]; then
    csr_home="$HOME"
    while [ "${csr_home%/}" != "$csr_home" ]; do
      csr_home="${csr_home%/}"
    done
    if [ -z "$csr_home" ]; then csr_home="/"; fi
    csr_home_lower="$(printf '%s' "$csr_home" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
    if [ "$csr_lower" = "$csr_home_lower" ]; then
      die "refusing to mount \$HOME ('$csr_orig') as --sandbox-root; choose a dedicated workspace subdirectory"
    fi
  fi
}

validate_sandbox_root_path() {
  vsr_raw="$1"
  if [ -z "$vsr_raw" ]; then
    die "--sandbox $SANDBOX_MODE requires --sandbox-root <dir> (choose a dedicated project subdirectory, not / or \$HOME)"
  fi
  vsr_ctrl_count="$(printf '%s' "$vsr_raw" | LC_ALL=C tr -cd '\000-\037\177' | wc -c | tr -d '[:space:]')"
  if [ "${vsr_ctrl_count:-0}" -gt 0 ]; then
    die "--sandbox-root must not contain control characters or newlines"
  fi
  case "$vsr_raw" in
    /*) ;;
    *) die "--sandbox-root must be an absolute path (got '$vsr_raw'); relative and '~' paths are rejected" ;;
  esac
  case "$vsr_raw" in
    //*) die "--sandbox-root must be a normalized absolute path without leading '//'" ;;
  esac
  case "/$vsr_raw/" in
    */../*) die "--sandbox-root must not contain '..' path traversal components" ;;
    */./*) die "--sandbox-root must be normalized without '.' path components" ;;
  esac

  vsr_norm="$vsr_raw"
  while [ "${vsr_norm%/}" != "$vsr_norm" ]; do
    vsr_norm="${vsr_norm%/}"
  done
  if [ -z "$vsr_norm" ]; then
    vsr_norm="/"
  fi

  check_sandbox_root_not_root_or_home "$vsr_norm" "$vsr_raw"

  # If the path or symlink already exists on disk, canonicalize it to reject
  # symlink escapes pointing to / or $HOME and reject non-directories.
  if [ -e "$vsr_norm" ] || [ -L "$vsr_norm" ]; then
    if [ ! -d "$vsr_norm" ]; then
      die "--sandbox-root '$vsr_raw' exists but is not a directory (or is a broken symlink)"
    fi
    vsr_real="$(CDPATH= cd -P -- "$vsr_norm" && pwd -P)"
    check_sandbox_root_not_root_or_home "$vsr_real" "$vsr_raw"
    SANDBOX_ROOT="$vsr_real"
  else
    if [ "$DRY_RUN" -eq 0 ] && [ "$SANDBOX_MODE" != "none" ]; then
      die "--sandbox-root '$vsr_raw' does not exist; create the directory first or choose an existing project directory"
    fi
    SANDBOX_ROOT="$vsr_norm"
  fi
}

# --------------------------------------------------------------------------
# Paths
# --------------------------------------------------------------------------
resolve_prefix() {
  case "$PREFIX_RAW" in
    "~") PREFIX="$HOME" ;;
    "~/"*) PREFIX="$HOME/${PREFIX_RAW#\~/}" ;;
    *) PREFIX="$PREFIX_RAW" ;;
  esac
  case "$PREFIX" in
    /*) ;;
    *) PREFIX="$PWD/$PREFIX" ;;
  esac
  if [ -d "$PREFIX" ]; then
    PREFIX="$(cd "$PREFIX" && pwd -P)"
  fi
  if [ -z "$PREFIX" ]; then
    PREFIX="/"
  fi
  while [ "${PREFIX%/}" != "$PREFIX" ]; do
    PREFIX="${PREFIX%/}"
  done
  if [ -z "$PREFIX" ]; then
    PREFIX="/"
  fi
  case "$PREFIX" in
    "/"|"$HOME") die "refusing to use '$PREFIX' as the install prefix; choose a dedicated directory such as ~/.morehelm" ;;
  esac
  derive_paths
}

resolve_app_dir() {
  if [ -f "$SRC_DIR/apps/server/package.json" ]; then
    APP_DIR="$SRC_DIR"
  elif [ -f "$SRC_DIR/morehelm/apps/server/package.json" ]; then
    APP_DIR="$SRC_DIR/morehelm"
  else
    APP_DIR="$SRC_DIR"
  fi
}

derive_paths() {
  BIN_DIR="$PREFIX/bin"
  ETC_DIR="$PREFIX/etc"
  LOG_DIR="$PREFIX/logs"
  DATA_DIR="$PREFIX/data"
  CACHE_DIR="$PREFIX/cache"
  if [ -n "$SOURCE_RAW" ]; then
    [ -d "$SOURCE_RAW" ] || die "--source directory does not exist: $SOURCE_RAW"
    SOURCE_DIR="$(CDPATH= cd -- "$SOURCE_RAW" && pwd)"
    if [ -f "$SOURCE_DIR/apps/server/package.json" ]; then
      SRC_DIR="$SOURCE_DIR"
      APP_DIR="$SOURCE_DIR"
    elif [ -f "$SOURCE_DIR/morehelm/apps/server/package.json" ]; then
      SRC_DIR="$SOURCE_DIR"
      APP_DIR="$SOURCE_DIR/morehelm"
    else
      die "--source is not a MoreHelm checkout (expected apps/server/package.json or legacy morehelm/apps/server/package.json under $SOURCE_DIR)"
    fi
  else
    SRC_DIR="$PREFIX/src"
    resolve_app_dir
  fi
  NODE_DIR="$PREFIX/node"
  HUB_ENV_FILE="$ETC_DIR/hub.env"
  OT_ENV_FILE="$ETC_DIR/open-terminal.env"
  TUNNEL_KEY_FILE="$PREFIX/tunnel.key"
  TUNNEL_ENV_FILE="$ETC_DIR/tunnel.env"
  TUNNEL_CLIENT_SCRIPT="$BIN_DIR/node-tunnel.mjs"
  INSTALL_ENV_FILE="$ETC_DIR/install.env"
  SERVER_LAUNCHER="$BIN_DIR/morehelm-server"
  TERMINAL_LAUNCHER="$BIN_DIR/morehelm-terminal"
  NODE_CLI_SCRIPT="$BIN_DIR/morehelm-node"
  LAUNCHD_DIR="$HOME/Library/LaunchAgents"
  SYSTEMD_DIR="$HOME/.config/systemd/user"
}

# An empty data/ is what an install that stopped early leaves. A pre-existing hub may have
# users already, so it does not need a new bootstrap token. An existing token,
# when present, is still reused verbatim.
detect_existing_hub() {
  HUB_INSTALL_PREEXISTED=0
  [ "$MODE" = "hub" ] || return 0
  if [ -f "$HUB_ENV_FILE" ] || [ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ] || [ -f "$SERVER_LAUNCHER" ]; then
    HUB_INSTALL_PREEXISTED=1
  fi
}

resolve_effective_transport() {
  EFFECTIVE_TRANSPORT="direct"
  [ "$MODE" = "node" ] || return 0
  local hub_host="" hub_is_tailnet=0 has_ts=0 ts_bin_auto=""
  if [ -n "$PAIR_HUB_URL" ]; then
    hub_host="${PAIR_HUB_URL#*://}"
    hub_host="${hub_host%%/*}"
    case "$hub_host" in
      '['*) hub_host="${hub_host%%]*}]" ;;
      *) hub_host="${hub_host%%:*}" ;;
    esac
    case "$hub_host" in
      *.ts.net|127.*|localhost|*.localhost|::1|'[::1]') hub_is_tailnet=1 ;;
      100.*)
        local oct2="${hub_host#100.}"
        oct2="${oct2%%.*}"
        if [ "$oct2" -ge 64 ] 2>/dev/null && [ "$oct2" -le 127 ] 2>/dev/null; then
          hub_is_tailnet=1
        fi
        ;;
    esac
  fi
  if [ -n "$TUNNEL_DEVICE_ID" ] && [ -n "$TUNNEL_TOKEN" ]; then
    EFFECTIVE_TRANSPORT="tunnel"
  else
    case "$TRANSPORT" in
      tunnel) EFFECTIVE_TRANSPORT="tunnel" ;;
      direct) EFFECTIVE_TRANSPORT="direct" ;;
      *)
        # auto: prefer outbound tunnel ONLY for https:// hubs (non-tailnet or when Tailscale is absent).
        if [ -n "$PAIR_HUB_URL" ]; then
          ts_bin_auto="$(command -v tailscale 2>/dev/null || true)"
          if [ -z "$ts_bin_auto" ] && [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
            ts_bin_auto="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
          fi
          if [ -n "$ts_bin_auto" ] && [ -n "$("$ts_bin_auto" ip -4 2>/dev/null | head -n 1 || true)" ]; then
            has_ts=1
          fi
          case "$PAIR_HUB_URL" in
            https://*)
              if [ "$hub_is_tailnet" -eq 0 ] || [ "$has_ts" -eq 0 ]; then
                EFFECTIVE_TRANSPORT="tunnel"
              fi
              ;;
          esac
        elif [ -f "$TUNNEL_KEY_FILE" ]; then
          EFFECTIVE_TRANSPORT="tunnel"
        fi
        ;;
    esac
  fi
  if [ "$EFFECTIVE_TRANSPORT" = "tunnel" ] && [ -n "$PAIR_HUB_URL" ]; then
    case "$PAIR_HUB_URL" in
      http://*)
        if [ "$hub_is_tailnet" -eq 0 ] && [ "${MOREHELM_ALLOW_INSECURE_TUNNEL_WS:-0}" != "1" ]; then
          die "--transport tunnel requires an https:// hub URL (e.g. Cloudflare Tunnel) or a loopback/Tailscale hub; pass --transport direct for plain HTTP LAN."
        fi
        ;;
    esac
  fi
}

# Emit optional Cloudflare Access service-token headers in curl `-K -` format (never in argv).
emit_cf_access_curl_config() {
  if [ -n "$CF_ACCESS_CLIENT_ID" ] && [ -n "$CF_ACCESS_CLIENT_SECRET" ]; then
    local clean_id clean_sec
    clean_id="$(printf '%s' "$CF_ACCESS_CLIENT_ID" | tr -d '\r\n')"
    clean_sec="$(printf '%s' "$CF_ACCESS_CLIENT_SECRET" | tr -d '\r\n')"
    printf 'header = "CF-Access-Client-Id: %s"\n' "$(json_escape "$clean_id")"
    printf 'header = "CF-Access-Client-Secret: %s"\n' "$(json_escape "$clean_sec")"
  fi
}

maybe_autobind_node_terminal() {
  resolve_effective_transport
  if [ "$MODE" = "node" ] && [ "$EFFECTIVE_TRANSPORT" = "tunnel" ]; then
    log "node mode: transport = tunnel (outbound WebSocket; binding Open Terminal strictly to $TERMINAL_BIND)"
    return 0
  fi
  if [ "$MODE" = "node" ] && [ "$TERMINAL_BIND_EXPLICIT" -eq 0 ]; then
    ts_bin="$(command -v tailscale 2>/dev/null || true)"
    if [ -z "$ts_bin" ] && [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
      ts_bin="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    fi
    if [ -n "$ts_bin" ]; then
      ts_ip="$("$ts_bin" ip -4 2>/dev/null | head -n 1 || true)"
      if [ -n "$ts_ip" ]; then
        TERMINAL_BIND="$ts_ip"
        log "node mode: binding Open Terminal to the Tailscale address $TERMINAL_BIND (use --terminal-bind to override)"
      else
        warn "Tailscale is installed but has no IPv4 address; Open Terminal stays on 127.0.0.1 and the hub will not reach it."
      fi
    else
      warn "Tailscale was not found; Open Terminal stays on 127.0.0.1. Install Tailscale and re-run, or pass --terminal-bind <tailnet-ip>."
    fi
  fi
}

resolve_urls() {
  if [ -n "$PUBLIC_URL" ]; then
    HUB_URL="$PUBLIC_URL"
  else
    HUB_URL="http://127.0.0.1:$HUB_PORT"
  fi
  DEVICE_HOST="$(advertised_host)"
  case "$DEVICE_HOST" in
    '['*) DEVICE_URL="http://$DEVICE_HOST:$TERMINAL_PORT" ;;
    *:*) DEVICE_URL="http://[$DEVICE_HOST]:$TERMINAL_PORT" ;;
    *) DEVICE_URL="http://$DEVICE_HOST:$TERMINAL_PORT" ;;
  esac
}

advertised_host() {
  case "$TERMINAL_BIND" in
    127.0.0.1|localhost|::1)
      printf '%s' "127.0.0.1"
      return 0
      ;;
    0.0.0.0|::|'')
      ;;
    *)
      printf '%s' "$TERMINAL_BIND"
      return 0
      ;;
  esac
  adv_ip=""
  if command -v tailscale >/dev/null 2>&1; then
    adv_ip="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "$adv_ip" ] && [ "$OS" = "macos" ]; then
    for adv_iface in en0 en1; do
      adv_ip="$(ipconfig getifaddr "$adv_iface" 2>/dev/null || true)"
      if [ -n "$adv_ip" ]; then break; fi
    done
  fi
  if [ -z "$adv_ip" ] && [ "$OS" = "linux" ]; then
    adv_ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [ -z "$adv_ip" ]; then
    adv_ip="$(hostname 2>/dev/null || printf '%s' 'this-machine')"
  fi
  printf '%s' "$adv_ip"
}

# --------------------------------------------------------------------------
# Preflight
# --------------------------------------------------------------------------
require_tool() {
  if ! command -v "$1" >/dev/null 2>&1; then
    case "$1" in
      git) die "'git' is required (install git and re-run)" ;;
      curl) die "'curl' is required (install curl and re-run)" ;;
      tar) die "'tar' is required (install tar and re-run)" ;;
      *) die "'$1' is required but was not found in PATH" ;;
    esac
  fi
}

check_build_tools() {
  if [ "$OS" = "macos" ]; then
    if ! xcode-select -p >/dev/null 2>&1; then
      warn "Xcode Command Line Tools were not found; npm ci may fail to build node-pty. Install them with 'xcode-select --install', then re-run."
    else
      log "Xcode Command Line Tools: present"
    fi
    return 0
  fi
  bt_missing=""
  for bt in make cc g++ python3; do
    if ! command -v "$bt" >/dev/null 2>&1; then bt_missing="$bt_missing $bt"; fi
  done
  if [ -n "$bt_missing" ]; then
    warn "missing build tools:$bt_missing — node-pty may fail to compile during npm ci."
    warn "Debian/Ubuntu: sudo apt-get install -y build-essential python3"
    warn "Fedora: sudo dnf install -y make gcc gcc-c++ python3"
    warn "(this installer never runs sudo; installing those packages is your choice)"
  else
    log "build tools: present"
  fi
}

container_daemon_ready() {
  local rt="$1"
  [ -n "$rt" ] || return 1
  if command -v timeout >/dev/null 2>&1; then
    if timeout 2 "$rt" info >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  "$rt" info >/dev/null 2>&1 &
  local pid=$!
  local tries=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$tries" -ge 20 ]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 1
    fi
    sleep 0.1 2>/dev/null || sleep 1
    tries=$((tries + 1))
  done
  if wait "$pid" 2>/dev/null; then
    return 0
  fi
  return 1
}

cleanup_stale_open_terminal_container() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  local rt_name rt_bin
  for rt_name in docker podman; do
    rt_bin="$(command -v "$rt_name" 2>/dev/null || true)"
    if [ -n "$rt_bin" ] && container_daemon_ready "$rt_bin"; then
      "$rt_bin" rm -f morehelm-open-terminal >/dev/null 2>&1 || true
    fi
  done
}

resolve_sandbox_backend() {
  SANDBOX_EFFECTIVE_BACKEND="none"
  SANDBOX_RUNTIME_BIN=""
  if [ "$SANDBOX_MODE" = "none" ]; then
    return 0
  fi

  if [ "$SANDBOX_NETWORK" = "allowlist" ]; then
    die "Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated)."
  fi

  rsb_docker_bin="$(command -v docker 2>/dev/null || true)"
  rsb_podman_bin="$(command -v podman 2>/dev/null || true)"
  rsb_docker=""
  rsb_podman=""
  if [ -n "$rsb_docker_bin" ] && container_daemon_ready "$rsb_docker_bin"; then
    rsb_docker="$rsb_docker_bin"
  elif [ -n "$rsb_podman_bin" ] && container_daemon_ready "$rsb_podman_bin"; then
    rsb_podman="$rsb_podman_bin"
  fi
  rsb_seatbelt=""
  if [ "$OS" = "macos" ] && [ -x "/usr/bin/sandbox-exec" ]; then
    rsb_seatbelt="/usr/bin/sandbox-exec"
  fi
  rsb_bwrap=""
  if [ "$OS" = "linux" ]; then
    if [ -x "/usr/bin/bwrap" ]; then
      rsb_bwrap="/usr/bin/bwrap"
    elif [ -x "/bin/bwrap" ]; then
      rsb_bwrap="/bin/bwrap"
    fi
  fi

  case "$SANDBOX_BACKEND" in
    container)
      if [ -n "$rsb_docker" ]; then
        SANDBOX_EFFECTIVE_BACKEND="container"
        SANDBOX_RUNTIME_BIN="$rsb_docker"
      elif [ -n "$rsb_podman" ]; then
        SANDBOX_EFFECTIVE_BACKEND="container"
        SANDBOX_RUNTIME_BIN="$rsb_podman"
      elif [ -n "$rsb_docker_bin" ] || [ -n "$rsb_podman_bin" ]; then
        die "container sandbox requested (--sandbox $SANDBOX_MODE --sandbox-backend container), but the Docker/Podman daemon is not running (info probe failed). Start Docker Desktop / Podman, pass --sandbox-backend os-native, or re-run with --sandbox none."
      else
        die "container sandbox requested (--sandbox $SANDBOX_MODE --sandbox-backend container), but neither docker nor podman was found. Install Docker/Podman, pass --sandbox-backend os-native, or re-run with --sandbox none."
      fi
      if [ "$SANDBOX_NETWORK" = "none" ]; then
        die "Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use --sandbox-network full (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt (--sandbox-backend os-native) for loopback-only network 'none'."
      fi
      ;;
    os-native)
      if [ "$OS" = "macos" ]; then
        if [ -n "$rsb_seatbelt" ]; then
          SANDBOX_EFFECTIVE_BACKEND="seatbelt"
          SANDBOX_RUNTIME_BIN="$rsb_seatbelt"
        else
          die "macOS OS-native sandbox (/usr/bin/sandbox-exec) is unavailable. Install Docker/Podman (--sandbox-backend container) or re-run with --sandbox none."
        fi
      elif [ "$OS" = "linux" ]; then
        if [ -n "$rsb_bwrap" ]; then
          if [ "$SANDBOX_NETWORK" = "none" ]; then
            die "Linux bubblewrap (bwrap) sandbox does not support network 'none' (--unshare-net isolates loopback and blocks host/hub health probes); use --sandbox-network full (filesystem-isolated with loopback/Tailscale binding), or macOS Seatbelt for loopback-only network 'none'."
          fi
          SANDBOX_EFFECTIVE_BACKEND="bwrap"
          SANDBOX_RUNTIME_BIN="$rsb_bwrap"
        else
          die "Linux OS-native sandbox requires bubblewrap (/usr/bin/bwrap), which was not found. Install bubblewrap, pass --sandbox-backend container, or re-run with --sandbox none."
        fi
      else
        die "OS-native sandbox is not supported on '$OS'; select --sandbox-backend container or re-run with --sandbox none."
      fi
      ;;
    auto)
      if [ "$SANDBOX_NETWORK" = "none" ]; then
        if [ "$OS" = "macos" ] && [ -n "$rsb_seatbelt" ]; then
          SANDBOX_EFFECTIVE_BACKEND="seatbelt"
          SANDBOX_RUNTIME_BIN="$rsb_seatbelt"
        elif [ -n "$rsb_docker" ] || [ -n "$rsb_podman" ]; then
          die "Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use --sandbox-network full (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network 'none'."
        elif [ -n "$rsb_bwrap" ]; then
          die "Linux bubblewrap (bwrap) sandbox does not support network 'none' (--unshare-net isolates loopback and blocks host/hub health probes); use --sandbox-network full (filesystem-isolated with loopback/Tailscale binding), or macOS Seatbelt for loopback-only network 'none'."
        else
          die "no sandbox backend available for --sandbox $SANDBOX_MODE (docker, podman, and OS-native sandbox were not found). Install Docker/Podman or bubblewrap, or re-run with --sandbox none."
        fi
      else
        if [ -n "$rsb_docker" ]; then
          SANDBOX_EFFECTIVE_BACKEND="container"
          SANDBOX_RUNTIME_BIN="$rsb_docker"
        elif [ -n "$rsb_podman" ]; then
          SANDBOX_EFFECTIVE_BACKEND="container"
          SANDBOX_RUNTIME_BIN="$rsb_podman"
        elif [ -n "$rsb_seatbelt" ]; then
          SANDBOX_EFFECTIVE_BACKEND="seatbelt"
          SANDBOX_RUNTIME_BIN="$rsb_seatbelt"
        elif [ -n "$rsb_bwrap" ]; then
          SANDBOX_EFFECTIVE_BACKEND="bwrap"
          SANDBOX_RUNTIME_BIN="$rsb_bwrap"
        else
          die "no sandbox backend available for --sandbox $SANDBOX_MODE (docker, podman, and OS-native sandbox were not found). Install Docker/Podman or bubblewrap, or re-run with --sandbox none."
        fi
      fi
      ;;
  esac
  log "sandbox: mode=$SANDBOX_MODE backend=$SANDBOX_EFFECTIVE_BACKEND ($SANDBOX_RUNTIME_BIN) network=$SANDBOX_NETWORK root=$SANDBOX_ROOT"
}

preflight() {
  step "Checking the host"
  # A second install beside the old one would fight it for the same ports.
  if [ -d "$HOME/.overseeker/etc" ] && [ ! -d "$PREFIX/etc" ]; then
    die "this computer still has Overseeker, the earlier name of MoreHelm, in ~/.overseeker. Follow docs/renamed-from-overseeker.md first, so nothing is lost."
  fi
  case "$(uname -s)" in
    Darwin) OS="macos" ;;
    Linux) OS="linux" ;;
    *)
      die "unsupported operating system '$(uname -s)': this installer supports macOS and Linux. On Windows use scripts/install/install.ps1 (or Docker) — see docs/cross-platform.md."
      ;;
  esac
  case "$(uname -m)" in
    arm64|arm64e|aarch64) ARCH="arm64" ;;
    x86_64|amd64) ARCH="x64" ;;
    *) die "unsupported CPU architecture '$(uname -m)': supported are arm64 and x64." ;;
  esac
  log "platform: $OS/$ARCH"
  if [ "$(id -u)" -eq 0 ]; then
    warn "running as root: the prefix and the per-user services are meant for a normal account. Run this installer as the user who will use MoreHelm."
  fi
  require_tool curl
  require_tool tar
  if [ "$MODE" = "hub" ]; then
    require_tool git
    check_build_tools
  fi
  resolve_sandbox_backend
}

ensure_dirs() {
  step "Preparing $PREFIX"
  ensure_dir "$PREFIX" 755
  ensure_dir "$BIN_DIR" 755
  ensure_dir "$ETC_DIR" 700
  ensure_dir "$LOG_DIR" 700
  ensure_dir "$CACHE_DIR" 700
  if [ "$MODE" = "hub" ]; then
    ensure_dir "$DATA_DIR" 700
  fi
}

# --------------------------------------------------------------------------
# Source checkout (hub mode)
# --------------------------------------------------------------------------
sync_source() {
  if [ -n "$SOURCE_RAW" ]; then
    step "Using local MoreHelm source at $APP_DIR"
    [ -f "$APP_DIR/package-lock.json" ] || die "package-lock.json is missing from $APP_DIR; --source must point at a complete checkout."
    SOURCE_COMMIT="$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || printf 'local')"
    log "source: $APP_DIR ($SOURCE_COMMIT)"
    return 0
  fi
  repo_url="https://github.com/$REPO.git"
  step "Syncing the MoreHelm source into $SRC_DIR"
  if [ -d "$SRC_DIR/.git" ]; then
    log "existing checkout found"
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] git -C $SRC_DIR fetch --prune origin +refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      log "[dry-run] git -C $SRC_DIR merge --ff-only origin/$BRANCH"
      log "[dry-run] keep the checkout at its current commit (fast-forward only)"
      SOURCE_COMMIT="<current>"
      return 0
    fi
    if update_source_with_git; then
      log "updated to $(git -C "$SRC_DIR" rev-parse --short HEAD)"
    else
      warn "could not fast-forward $SRC_DIR; keeping the existing checkout"
      warn "current commit: $(git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || printf 'unknown')"
    fi
  else
    if [ -e "$SRC_DIR" ]; then
      die "$SRC_DIR exists but is not a git checkout. Move it away and re-run (this installer never deletes it)."
    fi
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] git clone --branch $BRANCH $repo_url $SRC_DIR"
      log "[dry-run] keep the checkout at its current commit"
      SOURCE_COMMIT="<cloned>"
      return 0
    fi
    run git clone --branch "$BRANCH" "$repo_url" "$SRC_DIR"
    log "cloned $REPO ($(git -C "$SRC_DIR" rev-parse --short HEAD))"
  fi
  resolve_app_dir
  SOURCE_COMMIT="$(git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || true)"
}

# Fast-forward only, so local edits are never discarded. Falls back to gh's
# credential helper if installed/authenticated (e.g. for a private fork).
update_source_with_git() {
  if git -C "$SRC_DIR" fetch --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"; then
    git -C "$SRC_DIR" merge --ff-only "origin/$BRANCH"
    return $?
  fi
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    git -C "$SRC_DIR" -c credential.helper='!gh auth git-credential' \
      fetch --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" || return 1
    git -C "$SRC_DIR" merge --ff-only "origin/$BRANCH"
    return $?
  fi
  return 1
}

build_morehelm() {
  step "Installing npm dependencies and building the web UI"
  if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$APP_DIR/package-lock.json" ]; then
    die "package-lock.json is missing from $APP_DIR; the checkout looks incomplete."
  fi
  if ! run_in "$APP_DIR" "$NPM_BIN" ci; then
    die "npm ci failed. macOS: install the Xcode Command Line Tools (xcode-select --install). Linux: install build-essential and python3. Then re-run. See docs/cross-platform.md."
  fi
  if ! run_in "$APP_DIR" "$NPM_BIN" run build -w apps/web; then
    die "the web build failed (npm run build -w apps/web). See the output above."
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$APP_DIR/apps/web/dist/index.html" ]; then
    die "the web build did not produce apps/web/dist/index.html."
  fi
}

# --------------------------------------------------------------------------
# Node.js (hub mode)
# --------------------------------------------------------------------------
ensure_node() {
  step "Checking Node.js (>= $NODE_MIN_VERSION)"
  NODE_BIN=""
  NODE_BIN_DIR=""
  NPM_BIN=""
  if [ "$BUNDLE_NODE" -eq 0 ] && command -v node >/dev/null 2>&1; then
    node_v="$(node -p 'process.versions.node' 2>/dev/null || true)"
    if [ -n "$node_v" ] && version_ge "$node_v" "$NODE_MIN_VERSION"; then
      NODE_BIN="$(command -v node)"
      NODE_BIN_DIR="$(cd "$(dirname "$NODE_BIN")" && pwd -P)"
      log "using system Node v$node_v ($NODE_BIN)"
    else
      log "system Node ${node_v:-unknown} is older than or unusable for $NODE_MIN_VERSION"
    fi
  fi
  if [ -z "$NODE_BIN" ] && [ -x "$NODE_DIR/bin/node" ]; then
    node_v="$("$NODE_DIR/bin/node" -p 'process.versions.node' 2>/dev/null || true)"
    if [ -n "$node_v" ] && version_ge "$node_v" "$NODE_MIN_VERSION"; then
      NODE_BIN="$NODE_DIR/bin/node"
      NODE_BIN_DIR="$NODE_DIR/bin"
      log "using bundled Node v$node_v ($NODE_BIN)"
    fi
  fi
  if [ -z "$NODE_BIN" ]; then
    install_bundled_node
  fi
  if [ -z "$NODE_BIN_DIR" ]; then
    NODE_BIN_DIR="$(cd "$(dirname "$NODE_BIN")" && pwd -P)"
  fi
  export PATH="$NODE_BIN_DIR:$PATH"
  if [ "$DRY_RUN" -eq 0 ] && [ ! -x "$NODE_BIN" ]; then
    die "Node.js was not found at $NODE_BIN after installation."
  fi
  if [ -z "$NPM_BIN" ]; then
    if [ -x "$NODE_BIN_DIR/npm" ]; then
      NPM_BIN="$NODE_BIN_DIR/npm"
    elif command -v npm >/dev/null 2>&1; then
      NPM_BIN="$(command -v npm)"
    else
      die "npm was not found next to Node ($NODE_BIN). Reinstall Node 24+ and re-run."
    fi
  fi
  NODE_VERSION_ACTUAL="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
  if [ -n "$NODE_VERSION_ACTUAL" ] && ! version_ge "$NODE_VERSION_ACTUAL" "$NODE_MIN_VERSION"; then
    die "Node $NODE_VERSION_ACTUAL at $NODE_BIN is older than the required $NODE_MIN_VERSION."
  fi
  log "npm: $NPM_BIN"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    return 0
  fi
}

verify_node_checksum() {
  vf_file="$1"
  vf_name="$2"
  vf_sums="$TMP_DIR/SHASUMS256.txt"
  if ! curl -fsSL --retry 2 --connect-timeout 20 -o "$vf_sums" "$NODE_DIST_URL/v$NODE_BUNDLE_VERSION/SHASUMS256.txt" 2>/dev/null; then
    die "could not fetch SHASUMS256.txt for Node v$NODE_BUNDLE_VERSION; refusing to install an unverified Node.js tarball. Check network access and re-run."
  fi
  vf_expected="$(awk -v n="$vf_name" '$2 == n { print $1; exit }' "$vf_sums")"
  if [ -z "$vf_expected" ]; then
    die "no checksum entry for $vf_name in SHASUMS256.txt; refusing to install an unverified Node.js tarball."
  fi
  vf_actual="$(sha256_of "$vf_file")"
  if [ -z "$vf_actual" ]; then
    die "no SHA-256 tool (sha256sum/shasum) found; refusing to install an unverified Node.js tarball."
  fi
  if [ "$vf_actual" != "$vf_expected" ]; then
    die "SHA-256 mismatch for $vf_name: expected $vf_expected, got $vf_actual"
  fi
  log "checksum verified: $vf_name"
}

install_bundled_node() {
  case "$OS" in
    macos) node_os="darwin" ;;
    linux) node_os="linux" ;;
  esac
  tarball="node-v${NODE_BUNDLE_VERSION}-${node_os}-${ARCH}.tar.gz"
  tarball_url="$NODE_DIST_URL/v$NODE_BUNDLE_VERSION/$tarball"
  step "Installing Node.js v$NODE_BUNDLE_VERSION into $NODE_DIR"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] download $tarball_url"
    log "[dry-run] verify it against $NODE_DIST_URL/v$NODE_BUNDLE_VERSION/SHASUMS256.txt"
    log "[dry-run] extract to $NODE_DIR"
    NODE_BIN="$NODE_DIR/bin/node"
    NODE_BIN_DIR="$NODE_DIR/bin"
    NPM_BIN="$NODE_DIR/bin/npm"
    return 0
  fi
  extract_dir="$(mktemp -d "$TMP_DIR/node.XXXXXX")"
  run curl -fL --retry 3 --connect-timeout 20 -o "$extract_dir/$tarball" "$tarball_url"
  verify_node_checksum "$extract_dir/$tarball" "$tarball"
  run mkdir -p "$extract_dir/out"
  run tar -xzf "$extract_dir/$tarball" -C "$extract_dir/out"
  node_tree="$extract_dir/out/node-v${NODE_BUNDLE_VERSION}-${node_os}-${ARCH}"
  if [ ! -x "$node_tree/bin/node" ]; then
    die "the Node.js archive did not contain bin/node (looked in $node_tree)"
  fi
  if [ -e "$NODE_DIR" ]; then
    node_backup="$NODE_DIR.bak.$(date +%Y%m%d-%H%M%S)"
    run mv "$NODE_DIR" "$node_backup"
    warn "moved the previous Node.js installation to $node_backup"
  fi
  run mv "$node_tree" "$NODE_DIR"
  node_v="$("$NODE_DIR/bin/node" -p 'process.versions.node')"
  if ! version_ge "$node_v" "$NODE_MIN_VERSION"; then
    die "installed Node v$node_v is older than $NODE_MIN_VERSION"
  fi
  log "installed Node v$node_v"
  NODE_BIN="$NODE_DIR/bin/node"
  NODE_BIN_DIR="$NODE_DIR/bin"
  NPM_BIN="$NODE_DIR/bin/npm"
}

# --------------------------------------------------------------------------
# uv and Open Terminal (both modes)
# --------------------------------------------------------------------------
# Mirrors verify_node_checksum: the pinned uv tarball is installed only
# when its SHA-256 matches the checksum Astral publishes next to it.
verify_uv_checksum() {
  vf_file="$1"
  vf_name="$2"
  vf_sums="$TMP_DIR/$vf_name.sha256"
  if ! curl -fsSL --retry 2 --connect-timeout 20 -o "$vf_sums" "$UV_DIST_URL/$UV_VERSION/$vf_name.sha256" 2>/dev/null; then
    die "could not fetch the SHA-256 for $vf_name (uv v$UV_VERSION); refusing to install an unverified uv binary. Check network access and re-run."
  fi
  vf_expected="$(awk '{ print $1; exit }' "$vf_sums")"
  if [ -z "$vf_expected" ]; then
    die "the checksum file for $vf_name (uv v$UV_VERSION) held no SHA-256; refusing to install an unverified uv binary."
  fi
  vf_actual="$(sha256_of "$vf_file")"
  if [ -z "$vf_actual" ]; then
    die "no SHA-256 tool (sha256sum/shasum) found; refusing to install an unverified uv binary."
  fi
  if [ "$vf_actual" != "$vf_expected" ]; then
    die "SHA-256 mismatch for $vf_name: expected $vf_expected, got $vf_actual"
  fi
  log "checksum verified: $vf_name"
}

install_bundled_uv() {
  case "$OS-$ARCH" in
    macos-arm64) uv_target="aarch64-apple-darwin" ;;
    macos-x64) uv_target="x86_64-apple-darwin" ;;
    linux-arm64) uv_target="aarch64-unknown-linux-gnu" ;;
    linux-x64) uv_target="x86_64-unknown-linux-gnu" ;;
    *) die "no pinned uv build for $OS-$ARCH; install uv manually from https://astral.sh/uv and re-run." ;;
  esac
  tarball="uv-${uv_target}.tar.gz"
  tarball_url="$UV_DIST_URL/$UV_VERSION/$tarball"
  step "Installing uv v$UV_VERSION into $BIN_DIR"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] download $tarball_url"
    log "[dry-run] verify it against $tarball_url.sha256"
    log "[dry-run] extract uv + uvx to $BIN_DIR"
    return 0
  fi
  extract_dir="$(mktemp -d "$TMP_DIR/uv.XXXXXX")"
  run curl -fL --retry 3 --connect-timeout 20 -o "$extract_dir/$tarball" "$tarball_url"
  verify_uv_checksum "$extract_dir/$tarball" "$tarball"
  run mkdir -p "$extract_dir/out"
  run tar -xzf "$extract_dir/$tarball" -C "$extract_dir/out"
  uv_tree="$extract_dir/out/uv-${uv_target}"
  if [ ! -x "$uv_tree/uv" ]; then
    die "the uv archive did not contain the uv binary (looked in $uv_tree)"
  fi
  run mkdir -p "$BIN_DIR"
  run cp "$uv_tree/uv" "$BIN_DIR/uv"
  run chmod +x "$BIN_DIR/uv"
  if [ -f "$uv_tree/uvx" ]; then
    run cp "$uv_tree/uvx" "$BIN_DIR/uvx"
    run chmod +x "$BIN_DIR/uvx"
  fi
  log "installed uv v$UV_VERSION"
}

ensure_uv() {
  step "Installing uv (Python tool runner)"
  UV_BIN=""
  if [ -x "$BIN_DIR/uv" ]; then
    UV_BIN="$BIN_DIR/uv"
    log "using uv from the prefix ($UV_BIN)"
  elif [ -x "$HOME/.local/bin/uv" ]; then
    UV_BIN="$HOME/.local/bin/uv"
    log "using uv from ~/.local/bin ($UV_BIN)"
  elif command -v uv >/dev/null 2>&1; then
    UV_BIN="$(command -v uv)"
    log "using uv from PATH ($UV_BIN)"
  else
    install_bundled_uv
    UV_BIN="$BIN_DIR/uv"
    log "installed uv into $BIN_DIR"
  fi
  if [ "$DRY_RUN" -eq 0 ] && ! "$UV_BIN" --version >/dev/null 2>&1; then
    die "uv at $UV_BIN is not runnable"
  fi
  UV_TOOL_DIR="$PREFIX/uv/tools"
  UV_TOOL_BIN_DIR="$BIN_DIR"
  UV_CACHE_DIR="$CACHE_DIR/uv"
  export UV_TOOL_DIR UV_TOOL_BIN_DIR UV_CACHE_DIR
}

install_open_terminal() {
  step "Installing Open Terminal (the device runtime)"
  if [ -x "$BIN_DIR/open-terminal" ]; then
    ot_current="$(UV_TOOL_DIR="$UV_TOOL_DIR" UV_TOOL_BIN_DIR="$UV_TOOL_BIN_DIR" UV_CACHE_DIR="$UV_CACHE_DIR" "$UV_BIN" tool list 2>/dev/null | awk '$1 == "open-terminal" { v = $2; sub(/^v/, "", v); print v; exit }')"
    if [ "$ot_current" = "$OPEN_TERMINAL_VERSION" ]; then
      log "already installed: $BIN_DIR/open-terminal (v$ot_current)"
      return 0
    fi
    log "upgrading Open Terminal from v${ot_current:-unknown} to v$OPEN_TERMINAL_VERSION"
    if ! run env UV_TOOL_DIR="$UV_TOOL_DIR" UV_TOOL_BIN_DIR="$UV_TOOL_BIN_DIR" UV_CACHE_DIR="$UV_CACHE_DIR" "$UV_BIN" tool install --force "open-terminal==$OPEN_TERMINAL_VERSION"; then
      die "uv tool install --force open-terminal==$OPEN_TERMINAL_VERSION failed. Check network access and re-run; or install it manually: uv tool install --force 'open-terminal==$OPEN_TERMINAL_VERSION'"
    fi
    return 0
  fi
  if ! run env UV_TOOL_DIR="$UV_TOOL_DIR" UV_TOOL_BIN_DIR="$UV_TOOL_BIN_DIR" UV_CACHE_DIR="$UV_CACHE_DIR" "$UV_BIN" tool install "open-terminal==$OPEN_TERMINAL_VERSION"; then
    die "uv tool install open-terminal==$OPEN_TERMINAL_VERSION failed. Check network access and re-run; or install it manually: uv tool install 'open-terminal==$OPEN_TERMINAL_VERSION'"
  fi
  if [ "$DRY_RUN" -eq 0 ] && [ ! -x "$BIN_DIR/open-terminal" ]; then
    die "Open Terminal was installed but $BIN_DIR/open-terminal is missing (unexpected uv tool bin directory)."
  fi
}

# --------------------------------------------------------------------------
# API key and generated config
# --------------------------------------------------------------------------
generate_api_key() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
  else
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  fi
}

# Open Terminal runs the agent through OpenCode. The hub speaks the 2.x config
# format, so a 1.x copy found on the machine is left alone but not used.
opencode_is_supported() {
  oc_major="$("$1" --version 2>/dev/null | sed -n 's/^[^0-9]*\([0-9][0-9]*\)\.[0-9].*/\1/p' | head -n 1)"
  [ "${oc_major:-0}" -ge 2 ] 2>/dev/null
}

# Never fatal: without the agent the device still pairs, and says what is missing.
ensure_opencode() {
  OPENCODE_BIN=""
  # A container sandbox brings its own tools; host programs are not visible in it.
  [ "$SANDBOX_EFFECTIVE_BACKEND" != "container" ] || return 0
  step "Checking OpenCode (runs the agent)"
  oc_own="$PREFIX/opencode/bin/opencode"
  for oc_candidate in "$oc_own" "$HOME/.opencode/bin/opencode" "$(command -v opencode 2>/dev/null || true)"; do
    if [ -n "$oc_candidate" ] && [ -x "$oc_candidate" ] && opencode_is_supported "$oc_candidate"; then
      OPENCODE_BIN="$oc_candidate"
      log "using OpenCode at $OPENCODE_BIN"
      return 0
    fi
  done
  # In a subshell, so a failed Node.js download cannot end the whole install.
  if (
    ensure_node
    run "$NPM_BIN" install --global --prefix "$PREFIX/opencode" --allow-scripts=@opencode/cli --no-audit --no-fund "@opencode/cli@$OPENCODE_VERSION"
  ); then
    if [ "$DRY_RUN" -eq 1 ] || { [ -x "$oc_own" ] && opencode_is_supported "$oc_own"; }; then
      OPENCODE_BIN="$oc_own"
      return 0
    fi
  fi
  warn "OpenCode was not installed; continuing without the agent."
}

# Claude, Codex, and Gemini are optional. Claude and Codex each need a pinned
# adapter beside Open Terminal; Gemini CLI speaks native ACP (`gemini --acp`)
# directly when installed on PATH (or pinned @google/gemini-cli with
# --with-gemini). People sign in with those programs, never with MoreHelm.
find_cli() {
  for cli_candidate in "$(command -v "$1" 2>/dev/null || true)" "$HOME/.local/bin/$1" /opt/homebrew/bin/"$1" /usr/local/bin/"$1"; do
    if [ -n "$cli_candidate" ] && [ -x "$cli_candidate" ]; then
      printf '%s' "$cli_candidate"
      return 0
    fi
  done
}

# install_adapter <id> <package> <version> [npm flags…]; sets ADAPTER_ENTRY.
install_adapter() {
  adapter_dir="$PREFIX/agents/$1"
  adapter_root="$adapter_dir/node_modules/@agentclientprotocol/$2"
  ADAPTER_ENTRY="$adapter_root/dist/index.js"
  adapter_pkg="@agentclientprotocol/$2@$3"
  adapter_have="$("$NODE_BIN" -p 'require(process.argv[1]).version' "$adapter_root/package.json" 2>/dev/null || true)"
  [ "$adapter_have" != "$3" ] || return 0
  shift 3
  run "$NPM_BIN" install --prefix "$adapter_dir" --no-audit --no-fund "$@" "$adapter_pkg"
}

# install_gemini_cli <version>; sets GEMINI_CLI_ENTRY.
install_gemini_cli() {
  gemini_dir="$PREFIX/agents/gemini"
  gemini_root="$gemini_dir/node_modules/@google/gemini-cli"
  GEMINI_CLI_ENTRY="$gemini_root/bundle/gemini.js"
  gemini_pkg="@google/gemini-cli@$1"
  gemini_have="$("$NODE_BIN" -p 'require(process.argv[1]).version' "$gemini_root/package.json" 2>/dev/null || true)"
  [ "$gemini_have" != "$1" ] || return 0
  run "$NPM_BIN" install --prefix "$gemini_dir" --no-audit --no-fund "$gemini_pkg"
}

# Needs NODE_BIN and NPM_BIN. Sets ACP_AGENTS_JSON (Open Terminal's list of
# extra agents; other people's entries in it are kept) and CLAUDE_BIN.
setup_agents() {
  ACP_AGENTS_JSON=""
  CLAUDE_BIN="$(find_cli claude)"
  codex_bin="$(find_cli codex)"
  gemini_bin="$(find_cli gemini)"
  agents_old="$(read_env_value "$OT_ENV_FILE" "OPEN_TERMINAL_ACP_AGENTS")"
  set --
  if [ -n "$CLAUDE_BIN" ]; then
    # The adapter runs the person's own claude, so its bundled copy is left out.
    if install_adapter claude claude-agent-acp "$CLAUDE_ACP_VERSION" --omit=optional; then
      set -- "$@" claude Claude node "$ADAPTER_ENTRY"
    else
      warn "the Claude adapter could not be installed; re-run the installer to try again"
      CLAUDE_BIN=""
    fi
  fi
  # Once set up it stays, so a re-run without --with-codex does not take it away.
  if [ -n "$codex_bin" ] || [ "${WITH_CODEX:-0}" -eq 1 ] || [ -d "$PREFIX/agents/codex" ]; then
    if install_adapter codex codex-acp "$CODEX_ACP_VERSION"; then
      set -- "$@" codex Codex node "$ADAPTER_ENTRY"
    else
      warn "the Codex adapter could not be installed; re-run the installer to try again"
    fi
  fi
  # Gemini CLI speaks native ACP (`gemini --acp`). Prefer the person's installed
  # CLI when present; otherwise install pinned @google/gemini-cli when requested.
  if [ -n "$gemini_bin" ]; then
    set -- "$@" gemini Gemini native-acp "$gemini_bin"
  elif [ "${WITH_GEMINI:-0}" -eq 1 ] || [ -d "$PREFIX/agents/gemini" ]; then
    if install_gemini_cli "$GEMINI_CLI_VERSION"; then
      set -- "$@" gemini Gemini node-acp "$GEMINI_CLI_ENTRY"
    else
      warn "Gemini CLI could not be installed; re-run the installer to try again"
    fi
  fi
  [ "$#" -gt 0 ] || [ -n "$agents_old" ] || return 0
  ACP_AGENTS_JSON="$("$NODE_BIN" -e '
    const [old, node, ...rest] = process.argv.slice(1)
    let agents = {}
    try { agents = JSON.parse(old || "{}") } catch {}
    delete agents.claude
    delete agents.codex
    delete agents.gemini
    const quoted = (path) => `"${path.replaceAll("\\", "/")}"`
    for (let i = 0; i < rest.length; i += 4) {
      const [id, name, mode, target] = rest.slice(i, i + 4)
      const command =
        mode === "native-acp"
          ? `${quoted(target)} --acp`
          : mode === "node-acp"
            ? `${quoted(node)} ${quoted(target)} --acp`
            : `${quoted(node)} ${quoted(target)}`
      agents[id] = { name, command }
    }
    process.stdout.write(JSON.stringify(agents))
  ' -- "$agents_old" "$NODE_BIN" "$@")"
}

write_agent_env() {
  agent_kvs=()
  if [ -n "$ACP_AGENTS_JSON" ]; then
    agent_kvs+=("OPEN_TERMINAL_ACP_AGENTS=$(shq "$ACP_AGENTS_JSON")")
  fi
  if [ -n "$CLAUDE_BIN" ]; then
    agent_kvs+=("CLAUDE_CODE_EXECUTABLE=$(shq "$CLAUDE_BIN")")
  fi
  [ "${#agent_kvs[@]}" -eq 0 ] || merge_env_file "$OT_ENV_FILE" "# Open Terminal environment for the MoreHelm device host." "${agent_kvs[@]}"
}

# Never fatal: the computer works without them.
ensure_agents() {
  if [ -z "$(find_cli claude)$(find_cli codex)$(find_cli gemini)" ] &&
    [ "${WITH_CODEX:-0}" -eq 0 ] && [ "${WITH_GEMINI:-0}" -eq 0 ] &&
    [ ! -d "$PREFIX/agents/codex" ] && [ ! -d "$PREFIX/agents/gemini" ] &&
    [ -z "$(read_env_value "$OT_ENV_FILE" "OPEN_TERMINAL_ACP_AGENTS")" ]; then
    return 0
  fi
  step "Setting up Claude, Codex, and Gemini"
  if [ "$SANDBOX_EFFECTIVE_BACKEND" != "none" ]; then
    log "skipped: they are not supported inside a sandbox yet"
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] configure Claude, Codex, and Gemini ACP entries under $PREFIX/agents"
    return 0
  fi
  # In a subshell first, so a failed Node.js download cannot end the whole install.
  if ! (ensure_node); then
    warn "Claude, Codex, and Gemini were not set up, because Node.js could not be installed"
    return 0
  fi
  ensure_node >/dev/null
  setup_agents
}

ensure_api_key() {
  step "Preparing the Open Terminal API key"
  existing_key="$(read_env_value "$OT_ENV_FILE" "OPEN_TERMINAL_API_KEY")"
  if [ -n "$existing_key" ]; then
    API_KEY="$existing_key"
    log "reusing the API key already stored in $OT_ENV_FILE"
  elif [ "$DRY_RUN" -eq 1 ]; then
    API_KEY="<generated-on-first-run>"
    log "[dry-run] generate a 256-bit API key and store it in $OT_ENV_FILE (mode 600)"
  else
    API_KEY="$(generate_api_key)"
    log "generated a new API key"
  fi
}

ensure_hub_secrets() {
  step "Preparing hub authentication secrets"
  existing_secret="$(read_env_value "$HUB_ENV_FILE" "INSTANCE_SECRET_KEY")"
  if [ -n "$existing_secret" ]; then
    INSTANCE_SECRET_KEY="$existing_secret"
    log "reusing INSTANCE_SECRET_KEY from $HUB_ENV_FILE"
  elif [ "$DRY_RUN" -eq 1 ]; then
    INSTANCE_SECRET_KEY="<generated-on-first-run>"
    log "[dry-run] generate a 32-byte INSTANCE_SECRET_KEY in $HUB_ENV_FILE (mode 600)"
  else
    INSTANCE_SECRET_KEY="$(generate_api_key)"
    log "generated a new 32-byte INSTANCE_SECRET_KEY"
  fi

  existing_setup_token="$(read_env_value "$HUB_ENV_FILE" "MOREHELM_SETUP_TOKEN")"
  SHOW_SETUP_TOKEN=0
  if [ -n "$existing_setup_token" ]; then
    SETUP_TOKEN="$existing_setup_token"
    log "reusing MOREHELM_SETUP_TOKEN from $HUB_ENV_FILE (not printing it again)"
  elif [ "$HUB_INSTALL_PREEXISTED" -eq 1 ]; then
    # The token protects only creation of the first user. Do not surprise an
    # existing installation by adding one; fresh configurations always get one.
    SETUP_TOKEN=""
    log "existing hub has no setup token; leaving MOREHELM_SETUP_TOKEN unset"
  elif [ "$DRY_RUN" -eq 1 ]; then
    SETUP_TOKEN="<generated-on-first-run>"
    SHOW_SETUP_TOKEN=1
    log "[dry-run] generate a 32-byte first-run MOREHELM_SETUP_TOKEN in $HUB_ENV_FILE (mode 600)"
  else
    SETUP_TOKEN="$(generate_api_key)"
    SHOW_SETUP_TOKEN=1
    log "generated a new 32-byte first-run setup token"
  fi
}

build_service_path() {
  SERVICE_PATH="$BIN_DIR"
  if [ -n "${NODE_BIN_DIR:-}" ]; then
    SERVICE_PATH="$SERVICE_PATH:$NODE_BIN_DIR"
  fi
  SERVICE_PATH="$SERVICE_PATH:$HOME/.opencode/bin:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
}

# Open Terminal's own CORS default allows ANY origin (with credentials).
# No supported MoreHelm flow calls Open Terminal cross-origin from a
# browser — the hub proxies device APIs — so the installer restricts it
# to the hub origin only (D-11). An explicit MOREHELM_OT_CORS_ORIGINS
# (comma-separated, Open Terminal's format) overrides the default; in
# node mode with --hub, the pairing hub's origin is the default.
resolve_ot_cors_origins() {
  if [ -n "${MOREHELM_OT_CORS_ORIGINS:-}" ]; then
    OT_CORS_ORIGINS="$MOREHELM_OT_CORS_ORIGINS"
  elif [ -n "$PAIR_HUB_URL" ]; then
    OT_CORS_ORIGINS="$PAIR_HUB_URL"
  else
    OT_CORS_ORIGINS="$HUB_URL"
  fi
}

write_open_terminal_env() {
  resolve_ot_cors_origins
  kvs=()
  kvs+=("OPEN_TERMINAL_HOST=$(shq "$TERMINAL_BIND")")
  kvs+=("OPEN_TERMINAL_PORT=$(shq "$TERMINAL_PORT")")
  kvs+=("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS=$(shq "$OT_CORS_ORIGINS")")
  kvs+=("OPEN_TERMINAL_API_KEY=$(shq "$API_KEY")")
  if [ -n "$OPENCODE_BIN" ]; then
    kvs+=("OPEN_TERMINAL_OPENCODE_COMMAND=$(shq "$OPENCODE_BIN")")
  fi
  kvs+=("MOREHELM_SANDBOX_MODE=$(shq "$SANDBOX_MODE")")
  kvs+=("MOREHELM_SANDBOX_BACKEND=$(shq "$SANDBOX_BACKEND")")
  kvs+=("MOREHELM_SANDBOX_NETWORK=$(shq "$SANDBOX_NETWORK")")
  kvs+=("MOREHELM_SANDBOX_ROOT=$(shq "$SANDBOX_ROOT")")
  merge_env_file "$OT_ENV_FILE" "# Open Terminal environment for the MoreHelm device host.
# Generated by scripts/install/install.sh. Keep this file private (mode 600):
# OPEN_TERMINAL_API_KEY grants a shell as this user. The launcher exports it
# in the process environment and Open Terminal reads it from there; it is
# never passed on the command line, where any local process could read it.
# OPEN_TERMINAL_CORS_ALLOWED_ORIGINS restricts which web origins may call
# Open Terminal's API cross-origin (its own default allows any origin); the
# installer sets it to the hub origin only — see scripts/install/README.md.
# Restart the service after editing." \
    "${kvs[@]}"
  write_agent_env
}

prompt_hub_setup() {
  [ "$MODE" = "hub" ] || return 0
  [ "$DRY_RUN" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ] || return 0
  [ -t 0 ] && [ -t 1 ] || return 0

  local existing_ot_url existing_local ans
  existing_ot_url="$(read_env_value "$HUB_ENV_FILE" "MOREHELM_HUB_OPEN_TERMINAL_URL")"
  existing_local="$(read_env_value "$HUB_ENV_FILE" "MOREHELM_ALLOW_LOCAL_TERMINAL")"

  if [ "$AUTO_CONNECT_HUB_TERMINAL_EXPLICIT" -eq 0 ] && [ -z "$existing_ot_url" ]; then
    printf '\n'
    printf '    Auto-connect this computer'\''s Open Terminal device to MoreHelm? [Y/n]: '
    if IFS= read -r ans; then
      case "$ans" in
        [Nn]*) AUTO_CONNECT_HUB_TERMINAL=0 ;;
        *) AUTO_CONNECT_HUB_TERMINAL=1 ;;
      esac
    fi
  fi

  if [ "$ALLOW_LOCAL_TERMINAL_EXPLICIT" -eq 0 ] && [ -z "$existing_local" ]; then
    printf '    Trusted single-user hub: also allow direct local hub access (MOREHELM_ALLOW_LOCAL_TERMINAL=1)? [y/N]: '
    if IFS= read -r ans; then
      case "$ans" in
        [Yy]*) ALLOW_LOCAL_TERMINAL_OPT="1" ;;
        *) ALLOW_LOCAL_TERMINAL_OPT="0" ;;
      esac
    fi
  fi
}

write_hub_env() {
  database_url="pglite://$DATA_DIR"
  allow_registration="$(read_env_value "$HUB_ENV_FILE" "ALLOW_REGISTRATION")"
  if [ -z "$allow_registration" ]; then allow_registration="false"; fi
  if [ -n "$ALLOW_LOCAL_TERMINAL_OPT" ]; then
    allow_local_terminal="$ALLOW_LOCAL_TERMINAL_OPT"
  else
    allow_local_terminal="$(read_env_value "$HUB_ENV_FILE" "MOREHELM_ALLOW_LOCAL_TERMINAL")"
    if [ -z "$allow_local_terminal" ]; then allow_local_terminal="0"; fi
  fi
  kvs=()
  kvs+=("NODE_ENV=$(shq "production")")
  kvs+=("HOST=$(shq "$HUB_HOST")")
  kvs+=("PORT=$(shq "$HUB_PORT")")
  kvs+=("PUBLIC_URL=$(shq "$HUB_URL")")
  kvs+=("DATABASE_URL=$(shq "$database_url")")
  kvs+=("WEB_DIST=$(shq "$APP_DIR/apps/web/dist")")
  kvs+=("INSTANCE_SECRET_KEY=$(shq "$INSTANCE_SECRET_KEY")")
  kvs+=("ALLOW_REGISTRATION=$(shq "$allow_registration")")
  kvs+=("MOREHELM_ALLOW_LOCAL_TERMINAL=$(shq "$allow_local_terminal")")
  if [ "$AUTO_CONNECT_HUB_TERMINAL" -eq 1 ]; then
    hub_ot_name="$(node_display_name)"
    if [ -z "$hub_ot_name" ]; then hub_ot_name="This hub"; fi
    kvs+=("MOREHELM_HUB_OPEN_TERMINAL_URL=$(shq "$DEVICE_URL")")
    kvs+=("MOREHELM_HUB_OPEN_TERMINAL_TOKEN=$(shq "$API_KEY")")
    kvs+=("MOREHELM_HUB_OPEN_TERMINAL_NAME=$(shq "$hub_ot_name")")
    kvs+=("MOREHELM_HUB_SANDBOX_MODE=$(shq "$SANDBOX_MODE")")
    kvs+=("MOREHELM_HUB_SANDBOX_BACKEND=$(shq "$(sandbox_schema_backend)")")
    kvs+=("MOREHELM_HUB_SANDBOX_NETWORK=$(shq "$SANDBOX_NETWORK")")
    if [ "$SANDBOX_MODE" != "none" ]; then
      kvs+=("MOREHELM_HUB_SANDBOX_ROOT=$(shq "$SANDBOX_ROOT")")
    else
      kvs+=("MOREHELM_HUB_SANDBOX_ROOT=$(shq "")")
    fi
  fi
  if [ -n "$SETUP_TOKEN" ]; then
    kvs+=("MOREHELM_SETUP_TOKEN=$(shq "$SETUP_TOKEN")")
  fi
  # Tailscale Serve (and equivalent loopback HTTPS proxies) supplies forwarded
  # request metadata. Trust only loopback peers, and leave other explicit proxy
  # choices untouched when this install is not using that deployment shape.
  case "$HUB_HOST" in
    127.0.0.1|localhost|::1)
      case "$HUB_URL" in
        https://*) kvs+=("TRUST_PROXY=$(shq "loopback")") ;;
      esac
      ;;
  esac
  merge_env_file "$HUB_ENV_FILE" "# MoreHelm hub environment.
# Generated by scripts/install/install.sh and sourced by the hub launcher.
# Keep this file private (mode 600): INSTANCE_SECRET_KEY seals stored device
# credentials and MOREHELM_SETUP_TOKEN protects first-account creation.
# The setup token is shown only when first generated. Existing secrets are
# reused, never rotated by a re-run. Registration defaults to false after the
# first account; the legacy local terminal defaults to disabled. Other lines
# (for example OIDC_ISSUER or AUTH_RATE_LIMIT_MAX) are preserved. Restart the
# service after editing. DATABASE_URL=pglite://<prefix>/data keeps embedded
# Postgres state in the prefix; point it at a postgres:// URL for a server." \
    "${kvs[@]}"
}

write_launchers() {
  {
    cat <<EOF
#!/usr/bin/env bash
# Open Terminal launcher for this MoreHelm device host.
# Generated by scripts/install/install.sh — re-run the installer to regenerate.
set -euo pipefail

ENV_FILE=$(shq "$OT_ENV_FILE")
OT_BIN=$(shq "$BIN_DIR/open-terminal")
OT_PREFIX=$(shq "$PREFIX")
EOF
    cat <<'LAUNCHER_BODY'

if [ ! -f "$ENV_FILE" ]; then
  echo "morehelm-terminal: missing environment file $ENV_FILE (re-run the installer)" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

if [ -z "${OPEN_TERMINAL_API_KEY:-}" ]; then
  echo "morehelm-terminal: OPEN_TERMINAL_API_KEY is empty in $ENV_FILE" >&2
  exit 1
fi

OT_HOST="${OPEN_TERMINAL_HOST:-127.0.0.1}"
OT_PORT="${OPEN_TERMINAL_PORT:-18080}"
SB_MODE="${MOREHELM_SANDBOX_MODE:-none}"
SB_BACKEND="${MOREHELM_SANDBOX_BACKEND:-auto}"
SB_NETWORK="${MOREHELM_SANDBOX_NETWORK:-none}"
SB_ROOT="${MOREHELM_SANDBOX_ROOT:-}"

# Bounded size-based log rotation (default: rotate > 10 MiB, keep .1/.2/.3).
# Symlink-safe and atomic-rename based so logs cannot exhaust disk space.
rotate_log_if_needed() {
  local log_file="$1"
  local max_bytes="${2:-${MOREHELM_LOG_MAX_BYTES:-10485760}}"
  local max_backups="${3:-${MOREHELM_LOG_MAX_BACKUPS:-3}}"
  case "$max_bytes" in ''|*[!0-9]*) max_bytes=10485760 ;; esac
  case "$max_backups" in ''|*[!0-9]*) max_backups=3 ;; esac
  [ "$max_bytes" -gt 0 ] || max_bytes=10485760
  [ "$max_backups" -ge 1 ] || max_backups=3

  # Refuse to follow or overwrite symlinks.
  if [ -L "$log_file" ] || [ ! -f "$log_file" ]; then
    return 1
  fi
  local sz=0
  if stat -f '%z' "$log_file" >/dev/null 2>&1; then
    sz="$(stat -f '%z' "$log_file")"
  elif stat -c '%s' "$log_file" >/dev/null 2>&1; then
    sz="$(stat -c '%s' "$log_file")"
  else
    sz="$(wc -c < "$log_file" | tr -d '[:space:]')"
  fi
  case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
  if [ "$sz" -le "$max_bytes" ]; then
    return 1
  fi

  local idx="$max_backups"
  while [ "$idx" -ge 1 ]; do
    if [ -L "${log_file}.${idx}" ]; then
      return 1
    fi
    idx=$((idx - 1))
  done

  if [ -f "${log_file}.${max_backups}" ]; then
    rm -f -- "${log_file}.${max_backups}" 2>/dev/null || true
  fi
  idx=$((max_backups - 1))
  while [ "$idx" -ge 1 ]; do
    if [ -f "${log_file}.${idx}" ]; then
      mv -f -- "${log_file}.${idx}" "${log_file}.$((idx + 1))" 2>/dev/null || true
    fi
    idx=$((idx - 1))
  done
  mv -f -- "$log_file" "${log_file}.1" 2>/dev/null || return 1
  (umask 077 && : > "$log_file") 2>/dev/null || true
  return 0
}

OT_LOG_FILE="$OT_PREFIX/logs/open-terminal.log"
if rotate_log_if_needed "$OT_LOG_FILE"; then
  if [ ! -t 1 ]; then
    exec >> "$OT_LOG_FILE" 2>&1
  fi
fi

# Co-supervise outbound reverse-tunnel connector OUTSIDE any sandbox whenever
# tunnel.key + etc/tunnel.env + bin/node-tunnel.mjs exist; otherwise exec directly.
run_with_optional_tunnel() {
  TUNNEL_KEY="$OT_PREFIX/tunnel.key"
  TUNNEL_ENV="$OT_PREFIX/etc/tunnel.env"
  TUNNEL_MJS="$OT_PREFIX/bin/node-tunnel.mjs"
  TUNNEL_REVOKED="$OT_PREFIX/tunnel.revoked"
  TUNNEL_LOG="$OT_PREFIX/logs/tunnel.log"
  if [ -f "$TUNNEL_KEY" ] && [ -f "$TUNNEL_ENV" ] && [ -f "$TUNNEL_MJS" ]; then
    NODE_EXEC="$(command -v node || true)"
    if [ -x "$OT_PREFIX/node/bin/node" ]; then NODE_EXEC="$OT_PREFIX/node/bin/node"; fi
    if [ -n "$NODE_EXEC" ]; then
      OT_KEY_FILE="$OT_PREFIX/open-terminal.key"
      if [ ! -f "$OT_KEY_FILE" ]; then
        (umask 077 && printf '%s\n' "$OPEN_TERMINAL_API_KEY" > "$OT_KEY_FILE")
      fi
      export MOREHELM_TUNNEL_ENV_FILE="$TUNNEL_ENV"
      export MOREHELM_TUNNEL_KEY_FILE="$TUNNEL_KEY"
      export MOREHELM_TUNNEL_REVOKED_FILE="$TUNNEL_REVOKED"
      export MOREHELM_OPEN_TERMINAL_KEY_FILE="$OT_KEY_FILE"
      export MOREHELM_OPEN_TERMINAL_PORT="$OT_PORT"
      "$@" &
      OT_PID=$!
      (
        set +e
        NODE_PID=""
        SLEEP_PID=""
        cleanup_sup() {
          trap - TERM INT
          if [ -n "$NODE_PID" ]; then kill "$NODE_PID" 2>/dev/null || true; fi
          if [ -n "$SLEEP_PID" ]; then kill "$SLEEP_PID" 2>/dev/null || true; fi
          exit 0
        }
        trap cleanup_sup TERM INT
        backoff=2
        while kill -0 "$OT_PID" 2>/dev/null; do
          if [ -f "$TUNNEL_REVOKED" ]; then
            echo "morehelm-terminal: outbound tunnel permanently revoked (tunnel.revoked present)" >&2
            exit 0
          fi
          mkdir -p "$OT_PREFIX/logs" 2>/dev/null || true
          rotate_log_if_needed "$TUNNEL_LOG" || true
          if [ ! -L "$TUNNEL_LOG" ]; then
            (umask 077 && touch "$TUNNEL_LOG") 2>/dev/null || true
          fi
          started_at="$(date +%s)"
          if [ ! -L "$TUNNEL_LOG" ]; then
            "$NODE_EXEC" "$TUNNEL_MJS" >> "$TUNNEL_LOG" 2>&1 &
          else
            "$NODE_EXEC" "$TUNNEL_MJS" &
          fi
          NODE_PID=$!
          wait "$NODE_PID"
          rc=$?
          NODE_PID=""
          if [ -f "$TUNNEL_REVOKED" ]; then
            echo "morehelm-terminal: outbound tunnel permanently revoked (tunnel.revoked present)" >&2
            exit 0
          fi
          now_s="$(date +%s)"
          if [ $((now_s - started_at)) -ge 60 ]; then backoff=2; fi
          sleep "$backoff" &
          SLEEP_PID=$!
          wait "$SLEEP_PID"
          SLEEP_PID=""
          if [ "$backoff" -lt 30 ]; then backoff=$((backoff * 2)); fi
        done
      ) &
      TUNNEL_SUP_PID=$!
      cleanup_tunnel_children() {
        trap - TERM INT EXIT
        kill "$TUNNEL_SUP_PID" 2>/dev/null || true
        kill "$OT_PID" 2>/dev/null || true
        wait "$TUNNEL_SUP_PID" 2>/dev/null || true
        wait "$OT_PID" 2>/dev/null || true
      }
      trap cleanup_tunnel_children TERM INT EXIT
      ot_rc=0
      wait "$OT_PID" || ot_rc=$?
      cleanup_tunnel_children
      exit "$ot_rc"
    fi
  fi
  exec "$@"
}

# First-class No Sandbox mode (required for direct host tools / local CAD COM).
if [ "$SB_MODE" = "none" ]; then
  if [ ! -x "$OT_BIN" ]; then
    echo "morehelm-terminal: Open Terminal is not installed at $OT_BIN (re-run the installer)" >&2
    exit 1
  fi
  # The API key travels in the environment (exported from the env file above):
  # Open Terminal reads OPEN_TERMINAL_API_KEY itself. It is deliberately NOT
  # passed as a command-line flag, where any local process could read it.
  run_with_optional_tunnel "$OT_BIN" run --host "$OT_HOST" --port "$OT_PORT"
fi

case "$SB_MODE" in
  read-only|workspace) ;;
  *)
    echo "morehelm-terminal: unknown MOREHELM_SANDBOX_MODE '$SB_MODE'; refusing to start unsandboxed" >&2
    exit 1
    ;;
esac

case "$SB_BACKEND" in
  auto|container|os-native) ;;
  *)
    echo "morehelm-terminal: unknown MOREHELM_SANDBOX_BACKEND '$SB_BACKEND'; refusing to start unsandboxed" >&2
    exit 1
    ;;
esac

case "$SB_NETWORK" in
  none|full) ;;
  allowlist)
    echo "morehelm-terminal: Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated)." >&2
    exit 1
    ;;
  *)
    echo "morehelm-terminal: unknown MOREHELM_SANDBOX_NETWORK '$SB_NETWORK'; refusing to start unsandboxed" >&2
    exit 1
    ;;
esac

# Validate MOREHELM_SANDBOX_ROOT fail-closed before invoking any backend.
if [ -z "$SB_ROOT" ]; then
  echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT is required when MOREHELM_SANDBOX_MODE=$SB_MODE" >&2
  exit 1
fi
sb_ctrl_count="$(printf '%s' "$SB_ROOT" | LC_ALL=C tr -cd '\000-\037\177' | wc -c | tr -d '[:space:]')"
if [ "${sb_ctrl_count:-0}" -gt 0 ]; then
  echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT contains control characters; refusing to start" >&2
  exit 1
fi
case "$SB_ROOT" in
  /*) ;;
  *)
    echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT must be an absolute path; refusing to start" >&2
    exit 1
    ;;
esac
case "/$SB_ROOT/" in
  */../*|*/./*)
    echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT must not contain '..' or '.'; refusing to start" >&2
    exit 1
    ;;
esac
while [ "${SB_ROOT%/}" != "$SB_ROOT" ]; do SB_ROOT="${SB_ROOT%/}"; done
if [ -z "$SB_ROOT" ]; then SB_ROOT="/"; fi

check_runtime_root_not_root_or_home() {
  local candidate="$1"
  local lower rest home_norm home_lower
  lower="$(printf '%s' "$candidate" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    "/"|"/root"|"/users"|"/home")
      echo "morehelm-terminal: refusing to mount '$candidate' as sandbox workspace" >&2
      exit 1
      ;;
    "/users/"*|"/home/"*)
      rest="${lower#/users/}"
      if [ "$rest" = "$lower" ]; then rest="${lower#/home/}"; fi
      case "$rest" in
        */*) ;;
        *)
          echo "morehelm-terminal: refusing to mount bare home directory '$candidate' as sandbox workspace" >&2
          exit 1
          ;;
      esac
      ;;
  esac
  if [ -n "${HOME:-}" ]; then
    home_norm="$HOME"
    while [ "${home_norm%/}" != "$home_norm" ]; do home_norm="${home_norm%/}"; done
    if [ -z "$home_norm" ]; then home_norm="/"; fi
    home_lower="$(printf '%s' "$home_norm" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
    if [ "$lower" = "$home_lower" ]; then
      echo "morehelm-terminal: refusing to mount \$HOME as sandbox workspace" >&2
      exit 1
    fi
  fi
}

check_runtime_root_not_root_or_home "$SB_ROOT"
if [ ! -e "$SB_ROOT" ] && [ ! -L "$SB_ROOT" ]; then
  echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT '$SB_ROOT' does not exist; create the directory first" >&2
  exit 1
fi
if [ ! -d "$SB_ROOT" ]; then
  echo "morehelm-terminal: MOREHELM_SANDBOX_ROOT '$SB_ROOT' is not a directory" >&2
  exit 1
fi
SB_ROOT="$(CDPATH= cd -P -- "$SB_ROOT" && pwd -P)"
check_runtime_root_not_root_or_home "$SB_ROOT"

launcher_container_daemon_ready() {
  local rt="$1"
  [ -n "$rt" ] || return 1
  if command -v timeout >/dev/null 2>&1; then
    if timeout 2 "$rt" info >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  "$rt" info >/dev/null 2>&1 &
  local pid=$!
  local tries=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$tries" -ge 20 ]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 1
    fi
    sleep 0.1 2>/dev/null || sleep 1
    tries=$((tries + 1))
  done
  if wait "$pid" 2>/dev/null; then
    return 0
  fi
  return 1
}

SB_OS="$(uname -s)"
DOCKER_BIN="$(command -v docker 2>/dev/null || true)"
PODMAN_BIN="$(command -v podman 2>/dev/null || true)"
CONTAINER_BIN=""
if [ -n "$DOCKER_BIN" ] && launcher_container_daemon_ready "$DOCKER_BIN"; then
  CONTAINER_BIN="$DOCKER_BIN"
elif [ -n "$PODMAN_BIN" ] && launcher_container_daemon_ready "$PODMAN_BIN"; then
  CONTAINER_BIN="$PODMAN_BIN"
fi
BWRAP_BIN=""
if [ "$SB_OS" = "Linux" ]; then
  if [ -x "/usr/bin/bwrap" ]; then BWRAP_BIN="/usr/bin/bwrap"; elif [ -x "/bin/bwrap" ]; then BWRAP_BIN="/bin/bwrap"; fi
fi

CHOSEN=""
case "$SB_BACKEND" in
  container)
    if [ -n "$CONTAINER_BIN" ]; then
      if [ "$SB_NETWORK" = "none" ]; then
        echo "morehelm-terminal: Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use network 'full' (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network 'none'." >&2
        exit 1
      fi
      CHOSEN="container"
    fi
    ;;
  os-native)
    if [ "$SB_OS" = "Darwin" ] && [ -x "/usr/bin/sandbox-exec" ]; then
      CHOSEN="seatbelt"
    elif [ "$SB_OS" = "Linux" ] && [ -n "$BWRAP_BIN" ]; then
      if [ "$SB_NETWORK" = "none" ]; then
        echo "morehelm-terminal: Linux bubblewrap (bwrap) sandbox does not support network 'none' (--unshare-net isolates loopback and blocks host/hub health probes); use network 'full' (filesystem-isolated with loopback/Tailscale binding), or macOS Seatbelt for loopback-only network 'none'." >&2
        exit 1
      fi
      CHOSEN="bwrap"
    fi
    ;;
  auto)
    if [ "$SB_NETWORK" = "none" ]; then
      if [ "$SB_OS" = "Darwin" ] && [ -x "/usr/bin/sandbox-exec" ]; then
        CHOSEN="seatbelt"
      elif [ -n "$CONTAINER_BIN" ]; then
        echo "morehelm-terminal: Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use network 'full' (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network 'none'." >&2
        exit 1
      elif [ "$SB_OS" = "Linux" ] && [ -n "$BWRAP_BIN" ]; then
        echo "morehelm-terminal: Linux bubblewrap (bwrap) sandbox does not support network 'none' (--unshare-net isolates loopback and blocks host/hub health probes); use network 'full' (filesystem-isolated with loopback/Tailscale binding), or macOS Seatbelt for loopback-only network 'none'." >&2
        exit 1
      fi
    else
      if [ -n "$CONTAINER_BIN" ]; then
        CHOSEN="container"
      elif [ "$SB_OS" = "Darwin" ] && [ -x "/usr/bin/sandbox-exec" ]; then
        CHOSEN="seatbelt"
      elif [ "$SB_OS" = "Linux" ] && [ -n "$BWRAP_BIN" ]; then
        CHOSEN="bwrap"
      fi
    fi
    ;;
esac

if [ -z "$CHOSEN" ]; then
  echo "morehelm-terminal: sandbox mode '$SB_MODE' (backend '$SB_BACKEND') requested, but no supported sandbox backend is available. Refusing to start unsandboxed." >&2
  exit 1
fi

if [ "$CHOSEN" = "container" ]; then
  if [ "$SB_NETWORK" != "full" ]; then
    echo "morehelm-terminal: Container sandbox requires MOREHELM_SANDBOX_NETWORK=full; refusing to start." >&2
    exit 1
  fi
  MOUNT_OPT="rw"
  if [ "$SB_MODE" = "read-only" ]; then MOUNT_OPT="ro"; fi
  CONTAINER_HOST="0.0.0.0"
  PUBLISH_HOST="$OT_HOST"
  case "$PUBLISH_HOST" in
    '['*) ;;
    *:*) PUBLISH_HOST="[$PUBLISH_HOST]" ;;
  esac
  # Stop/remove any stale container from a previous run so restarts never leak orphans.
  "$CONTAINER_BIN" rm -f morehelm-open-terminal >/dev/null 2>&1 || true
  c_args=(
    run --rm
    --name morehelm-open-terminal
    --entrypoint open-terminal
    --cap-drop=ALL
    --security-opt=no-new-privileges
    --read-only
    --tmpfs /tmp:rw,noexec,nosuid,size=512m
    --tmpfs /home/user:rw,nosuid,size=256m
    --pids-limit 256
    --memory 2g
    -p "${PUBLISH_HOST}:${OT_PORT}:${OT_PORT}"
    -v "${SB_ROOT}:/workspace:${MOUNT_OPT}"
    -w /workspace
    -e HOME=/tmp
    -e XDG_DATA_HOME=/tmp/.local/share
    -e XDG_STATE_HOME=/tmp/.local/state
    -e XDG_CACHE_HOME=/tmp/.cache
    -e OPEN_TERMINAL_API_KEY
    -e OPEN_TERMINAL_HOST
    -e OPEN_TERMINAL_PORT
  )
  if [ -n "${OPEN_TERMINAL_CORS_ALLOWED_ORIGINS:-}" ]; then
    c_args+=(-e OPEN_TERMINAL_CORS_ALLOWED_ORIGINS)
  fi
  export OPEN_TERMINAL_HOST="$CONTAINER_HOST"
  export OPEN_TERMINAL_PORT="$OT_PORT"
  c_args+=("${OPEN_TERMINAL_IMAGE:-ghcr.io/open-webui/open-terminal:latest}" run --host "$CONTAINER_HOST" --port "$OT_PORT")
  run_with_optional_tunnel "$CONTAINER_BIN" "${c_args[@]}"
fi

if [ ! -x "$OT_BIN" ]; then
  echo "morehelm-terminal: Open Terminal is not installed at $OT_BIN (re-run the installer)" >&2
  exit 1
fi

if [ "$CHOSEN" = "seatbelt" ]; then
  assert_no_ctrl_chars() {
    anc_label="$1"
    anc_val="$2"
    anc_count="$(printf '%s' "$anc_val" | LC_ALL=C tr -cd '\000-\037\177' | wc -c | tr -d '[:space:]')"
    if [ "${anc_count:-0}" -gt 0 ]; then
      echo "morehelm-terminal: $anc_label contains control characters or newlines; refusing to generate Seatbelt profile" >&2
      exit 1
    fi
  }
  escape_sbpl() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
  }
  SB_TMP="${TMPDIR:-/tmp}"
  assert_no_ctrl_chars "TMPDIR" "$SB_TMP"
  case "$SB_TMP" in
    /*) ;;
    *)
      echo "morehelm-terminal: TMPDIR must be an absolute POSIX path; refusing to generate Seatbelt profile" >&2
      exit 1
      ;;
  esac
  case "$SB_TMP" in
    //*)
      echo "morehelm-terminal: TMPDIR must not start with '//'; refusing to generate Seatbelt profile" >&2
      exit 1
      ;;
  esac
  case "/$SB_TMP/" in
    */../*|*/./*)
      echo "morehelm-terminal: TMPDIR must not contain '..' or '.'; refusing to generate Seatbelt profile" >&2
      exit 1
      ;;
  esac
  while [ "${SB_TMP%/}" != "$SB_TMP" ]; do SB_TMP="${SB_TMP%/}"; done
  if [ -z "$SB_TMP" ] || [ "$SB_TMP" = "/" ]; then SB_TMP="/tmp"; fi
  SB_TMP_REAL="$(CDPATH= cd -P -- "$SB_TMP" 2>/dev/null && pwd -P || printf '%s' "$SB_TMP")"
  assert_no_ctrl_chars "resolved TMPDIR" "$SB_TMP_REAL"
  if [ -n "${HOME:-}" ]; then
    assert_no_ctrl_chars "HOME" "$HOME"
  fi
  if [ -n "${OT_PREFIX:-}" ]; then
    assert_no_ctrl_chars "OT_PREFIX" "$OT_PREFIX"
  fi

  # Redirect XDG writable data/state/cache into private 0700 dirs under TMPDIR
  # so opencode writes logs/state cleanly while still reading ~/.config/opencode.
  SB_XDG_BASE="${SB_TMP}/morehelm-sandbox-xdg"
  for sb_xdg_dir in "$SB_XDG_BASE" "$SB_XDG_BASE/data" "$SB_XDG_BASE/state" "$SB_XDG_BASE/cache"; do
    if [ -L "$sb_xdg_dir" ]; then
      echo "morehelm-terminal: refusing to use symlinked XDG directory '$sb_xdg_dir'" >&2
      exit 1
    fi
  done
  OLD_UMASK="$(umask)"
  umask 077
  mkdir -p "$SB_XDG_BASE/data" "$SB_XDG_BASE/state" "$SB_XDG_BASE/cache"
  chmod 700 "$SB_XDG_BASE" "$SB_XDG_BASE/data" "$SB_XDG_BASE/state" "$SB_XDG_BASE/cache"

  # Write Seatbelt profile atomically to a fixed 0600 path so restarts never
  # leak temp files in TMPDIR.
  SB_PROFILE_DIR="$OT_PREFIX/run"
  SB_PROFILE="$SB_PROFILE_DIR/seatbelt.sb"
  if [ -L "$SB_PROFILE_DIR" ] || ! mkdir -p "$SB_PROFILE_DIR" 2>/dev/null; then
    SB_PROFILE_DIR="$SB_TMP"
    SB_PROFILE="${SB_TMP}/morehelm-seatbelt-$(id -u).sb"
  else
    chmod 700 "$SB_PROFILE_DIR" 2>/dev/null || true
  fi
  SB_PROFILE_TMP="$(mktemp "${SB_PROFILE_DIR}/.seatbelt.tmp.XXXXXX")"
  chmod 600 "$SB_PROFILE_TMP"
  umask "$OLD_UMASK"

  ESC_WS="$(escape_sbpl "$SB_ROOT")"
  ESC_TMP="$(escape_sbpl "$SB_TMP")"
  ESC_TMP_REAL="$(escape_sbpl "$SB_TMP_REAL")"
  {
    printf '(version 1)\n(deny default)\n'
    printf '(allow process-exec)\n(allow process-fork)\n(allow signal (target same-sandbox))\n'
    printf '(allow sysctl-read)\n(allow mach-lookup)\n(allow ipc-posix-shm)\n'
    printf '(allow file-ioctl (literal "/dev/ptmx") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))\n'
    printf '(allow file-read*)\n'
    printf '(allow file-write*\n'
    if [ "$SB_MODE" = "workspace" ]; then
      printf '  (subpath "%s")\n' "$ESC_WS"
    fi
    printf '  (subpath "%s")\n' "$ESC_TMP"
    if [ "$ESC_TMP_REAL" != "$ESC_TMP" ]; then
      printf '  (subpath "%s")\n' "$ESC_TMP_REAL"
    fi
    printf '  (literal "/dev/null")\n  (literal "/dev/zero")\n  (literal "/dev/tty")\n  (literal "/dev/ptmx")\n  (regex #"^/dev/ttys[0-9]+$"))\n'
    printf '(deny file-read* file-write*\n'
    printf '  (regex #"^/Users/[^/]+/\\.ssh(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.aws(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.gnupg(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/Library/Keychains(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.morehelm/etc(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.morehelm/data(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.kube(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.docker(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.config/gh(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.netrc(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.npmrc(/|$)")\n'
    printf '  (regex #"^/Users/[^/]+/\\.pypirc(/|$)")'
    if [ -n "${HOME:-}" ]; then
      SB_HOME_NORM="$HOME"
      while [ "${SB_HOME_NORM%/}" != "$SB_HOME_NORM" ]; do SB_HOME_NORM="${SB_HOME_NORM%/}"; done
      if [ -n "$SB_HOME_NORM" ] && [ "$SB_HOME_NORM" != "/" ]; then
        case "$SB_HOME_NORM" in
          /*)
            case "$SB_HOME_NORM" in
              //*) ;;
              *)
                SB_HOME_ESC="$(escape_sbpl "$SB_HOME_NORM")"
                for sb_sec_sub in .ssh .aws .gnupg Library/Keychains .morehelm/etc .morehelm/data .kube .docker .config/gh .netrc .npmrc .pypirc; do
                  printf '\n  (subpath "%s/%s")' "$SB_HOME_ESC" "$sb_sec_sub"
                done
                ;;
            esac
            ;;
        esac
      fi
    fi
    if [ -n "${OT_PREFIX:-}" ]; then
      SB_PREF_NORM="$OT_PREFIX"
      while [ "${SB_PREF_NORM%/}" != "$SB_PREF_NORM" ]; do SB_PREF_NORM="${SB_PREF_NORM%/}"; done
      if [ -n "$SB_PREF_NORM" ] && [ "$SB_PREF_NORM" != "/" ]; then
        case "$SB_PREF_NORM" in
          /*)
            case "$SB_PREF_NORM" in
              //*) ;;
              *)
                SB_PREF_ESC="$(escape_sbpl "$SB_PREF_NORM")"
                printf '\n  (subpath "%s/etc")\n  (subpath "%s/data")' "$SB_PREF_ESC" "$SB_PREF_ESC"
                ;;
            esac
            ;;
        esac
      fi
    fi
    printf ')\n'
    printf '(allow network-bind)\n(allow network-inbound)\n(allow network* (local unix))\n'
    if [ "$SB_NETWORK" = "none" ]; then
      printf '(deny network-outbound)\n(allow network-outbound (remote unix-socket))\n(allow network-outbound (remote ip "localhost:*"))\n'
    else
      printf '(allow network-outbound)\n'
    fi
  } > "$SB_PROFILE_TMP"
  chmod 600 "$SB_PROFILE_TMP"
  mv -f "$SB_PROFILE_TMP" "$SB_PROFILE"
  export XDG_DATA_HOME="$SB_XDG_BASE/data"
  export XDG_STATE_HOME="$SB_XDG_BASE/state"
  export XDG_CACHE_HOME="$SB_XDG_BASE/cache"
  cd "$SB_ROOT"
  run_with_optional_tunnel /usr/bin/sandbox-exec -f "$SB_PROFILE" "$OT_BIN" run --host "$OT_HOST" --port "$OT_PORT"
fi

if [ "$CHOSEN" = "bwrap" ]; then
  if [ "$SB_NETWORK" != "full" ]; then
    echo "morehelm-terminal: Linux bubblewrap (bwrap) sandbox requires MOREHELM_SANDBOX_NETWORK=full; refusing to start." >&2
    exit 1
  fi
  SB_HOME="${HOME:-/home/sandbox}"
  sb_home_ctrl="$(printf '%s' "$SB_HOME" | LC_ALL=C tr -cd '\000-\037\177' | wc -c | tr -d '[:space:]')"
  if [ "${sb_home_ctrl:-0}" -gt 0 ]; then
    echo "morehelm-terminal: HOME contains control characters or newlines; refusing to start bwrap" >&2
    exit 1
  fi
  while [ "${SB_HOME%/}" != "$SB_HOME" ]; do SB_HOME="${SB_HOME%/}"; done
  if [ -z "$SB_HOME" ] || [ "$SB_HOME" = "/" ]; then SB_HOME="/home/sandbox"; fi
  MOUNT_FLAG="--bind"
  if [ "$SB_MODE" = "read-only" ]; then MOUNT_FLAG="--ro-bind"; fi
  bwrap_args=(
    --unshare-pid
    --unshare-ipc
    --unshare-uts
    --die-with-parent
    --ro-bind / /
    --dev /dev
    --proc /proc
    --tmpfs /tmp
    --dir /tmp/morehelm-sandbox-xdg
    --dir /tmp/morehelm-sandbox-xdg/data
    --dir /tmp/morehelm-sandbox-xdg/state
    --dir /tmp/morehelm-sandbox-xdg/cache
    --tmpfs "$SB_HOME"
  )
  # Collect read-only tool/uv/opencode directories under $HOME while keeping
  # ~/.ssh, ~/.aws, ~/.gnupg, ~/.morehelm/etc, and ~/.morehelm/data masked.
  bwrap_ro_seen=""
  add_bwrap_ro_dir() {
    local d="$1"
    [ -n "$d" ] && [ -d "$d" ] || return 0
    while [ "${d%/}" != "$d" ]; do d="${d%/}"; done
    [ -n "$d" ] && [ "$d" != "/" ] && [ "$d" != "$SB_HOME" ] || return 0
    case "$d" in
      "$SB_ROOT"|"$SB_ROOT"/*) return 0 ;;
      "$SB_HOME/.ssh"|"$SB_HOME/.ssh"/*|"$SB_HOME/.aws"|"$SB_HOME/.aws"/*|"$SB_HOME/.gnupg"|"$SB_HOME/.gnupg"/*) return 0 ;;
      "$SB_HOME/.morehelm/etc"|"$SB_HOME/.morehelm/etc"/*|"$SB_HOME/.morehelm/data"|"$SB_HOME/.morehelm/data"/*) return 0 ;;
      "$OT_PREFIX/etc"|"$OT_PREFIX/etc"/*|"$OT_PREFIX/data"|"$OT_PREFIX/data"/*) return 0 ;;
    esac
    case ":$bwrap_ro_seen:" in
      *":$d:"*) return 0 ;;
    esac
    bwrap_ro_seen="${bwrap_ro_seen:+$bwrap_ro_seen:}$d"
    bwrap_args+=(--ro-bind "$d" "$d")
  }
  add_bwrap_ro_dir "$(dirname "$OT_BIN")"
  OT_BIN_REAL="$(readlink -f "$OT_BIN" 2>/dev/null || true)"
  if [ -n "$OT_BIN_REAL" ]; then
    case "$OT_BIN_REAL" in
      "$SB_HOME/.morehelm/uv"/*) add_bwrap_ro_dir "$SB_HOME/.morehelm/uv" ;;
      "$OT_PREFIX/uv"/*) add_bwrap_ro_dir "$OT_PREFIX/uv" ;;
      "$SB_HOME/.local/share/uv"/*) add_bwrap_ro_dir "$SB_HOME/.local/share/uv" ;;
      "$SB_HOME"/*)
        ot_real_dir="$(dirname "$OT_BIN_REAL")"
        if [ "$(basename "$ot_real_dir")" = "bin" ]; then
          ot_real_parent="$(dirname "$ot_real_dir")"
          case "$ot_real_parent" in
            "$SB_HOME"|"$SB_HOME/.morehelm"|"$SB_HOME/.local"|"$SB_HOME/.local/share"|"$SB_HOME/.config")
              add_bwrap_ro_dir "$ot_real_dir"
              ;;
            *) add_bwrap_ro_dir "$ot_real_parent" ;;
          esac
        else
          add_bwrap_ro_dir "$ot_real_dir"
        fi
        ;;
    esac
  fi
  add_bwrap_ro_dir "$OT_PREFIX/bin"
  add_bwrap_ro_dir "$OT_PREFIX/uv"
  add_bwrap_ro_dir "$SB_HOME/.morehelm/uv"
  add_bwrap_ro_dir "$SB_HOME/.local/bin"
  add_bwrap_ro_dir "$SB_HOME/.local/share/uv"
  add_bwrap_ro_dir "$SB_HOME/.opencode/bin"
  add_bwrap_ro_dir "$OT_PREFIX/opencode"
  add_bwrap_ro_dir "$SB_HOME/.config/opencode"

  bwrap_args+=("$MOUNT_FLAG" "$SB_ROOT" "$SB_ROOT" --chdir "$SB_ROOT")
  bwrap_args+=(-- "$OT_BIN" run --host "$OT_HOST" --port "$OT_PORT")
  export TMPDIR="/tmp"
  export XDG_DATA_HOME="/tmp/morehelm-sandbox-xdg/data"
  export XDG_STATE_HOME="/tmp/morehelm-sandbox-xdg/state"
  export XDG_CACHE_HOME="/tmp/morehelm-sandbox-xdg/cache"
  run_with_optional_tunnel "$BWRAP_BIN" "${bwrap_args[@]}"
fi

echo "morehelm-terminal: internal error resolving sandbox backend; refusing to start unsandboxed" >&2
exit 1
LAUNCHER_BODY
  } | write_file "$TERMINAL_LAUNCHER" 755

  if [ "$MODE" = "hub" ]; then
    write_file "$SERVER_LAUNCHER" 755 <<EOF
#!/usr/bin/env bash
# MoreHelm hub server launcher.
# Generated by scripts/install/install.sh — re-run the installer to regenerate.
set -euo pipefail

ENV_FILE=$(shq "$HUB_ENV_FILE")
APP_DIR=$(shq "$APP_DIR")
NODE_BIN_DIR=$(shq "$NODE_BIN_DIR")
NPM_BIN=$(shq "$NPM_BIN")
SERVER_LOG_FILE=$(shq "$LOG_DIR/server.log")

export PATH="\$NODE_BIN_DIR:\${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"

rotate_server_log() {
  local log_file="\$1"
  local max_bytes="\${MOREHELM_LOG_MAX_BYTES:-10485760}"
  local max_backups="\${MOREHELM_LOG_MAX_BACKUPS:-3}"
  case "\$max_bytes" in ''|*[!0-9]*) max_bytes=10485760 ;; esac
  case "\$max_backups" in ''|*[!0-9]*) max_backups=3 ;; esac
  [ "\$max_bytes" -gt 0 ] || max_bytes=10485760
  [ "\$max_backups" -ge 1 ] || max_backups=3
  [ ! -L "\$log_file" ] && [ -f "\$log_file" ] || return 1
  local sz=0
  if stat -f '%z' "\$log_file" >/dev/null 2>&1; then
    sz="\$(stat -f '%z' "\$log_file")"
  elif stat -c '%s' "\$log_file" >/dev/null 2>&1; then
    sz="\$(stat -c '%s' "\$log_file")"
  else
    sz="\$(wc -c < "\$log_file" | tr -d '[:space:]')"
  fi
  case "\$sz" in ''|*[!0-9]*) sz=0 ;; esac
  [ "\$sz" -gt "\$max_bytes" ] || return 1
  local idx="\$max_backups"
  while [ "\$idx" -ge 1 ]; do
    [ ! -L "\${log_file}.\${idx}" ] || return 1
    idx=\$((idx - 1))
  done
  [ -f "\${log_file}.\${max_backups}" ] && rm -f -- "\${log_file}.\${max_backups}" 2>/dev/null || true
  idx=\$((max_backups - 1))
  while [ "\$idx" -ge 1 ]; do
    [ -f "\${log_file}.\${idx}" ] && mv -f -- "\${log_file}.\${idx}" "\${log_file}.\$((idx + 1))" 2>/dev/null || true
    idx=\$((idx - 1))
  done
  mv -f -- "\$log_file" "\${log_file}.1" 2>/dev/null || return 1
  (umask 077 && : > "\$log_file") 2>/dev/null || true
  return 0
}

if rotate_server_log "\$SERVER_LOG_FILE"; then
  if [ ! -t 1 ]; then
    exec >> "\$SERVER_LOG_FILE" 2>&1
  fi
fi

if [ ! -f "\$ENV_FILE" ]; then
  echo "morehelm-server: missing environment file \$ENV_FILE (re-run the installer)" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1090
. "\$ENV_FILE"
set +a

cd "\$APP_DIR"
exec "\$NPM_BIN" start -w apps/server
EOF
  fi
}

write_install_info() {
  installed_at="$(read_env_value "$INSTALL_ENV_FILE" "MOREHELM_INSTALLED_AT")"
  if [ -z "$installed_at" ]; then
    installed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  fi
  updated_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  source_commit="${SOURCE_COMMIT:-unavailable}"
  node_version="${NODE_VERSION_ACTUAL:-none}"
  node_bin="${NODE_BIN:-none}"
  kvs=()
  kvs+=("MOREHELM_INSTALLER_VERSION=$(shq "$INSTALLER_VERSION")")
  kvs+=("MOREHELM_INSTALL_MODE=$(shq "$MODE")")
  kvs+=("MOREHELM_PREFIX=$(shq "$PREFIX")")
  kvs+=("MOREHELM_REPO=$(shq "$REPO")")
  kvs+=("MOREHELM_BRANCH=$(shq "$BRANCH")")
  kvs+=("MOREHELM_SOURCE_COMMIT=$(shq "$source_commit")")
  kvs+=("MOREHELM_NODE_VERSION=$(shq "$node_version")")
  kvs+=("MOREHELM_NODE_BIN=$(shq "$node_bin")")
  kvs+=("MOREHELM_INSTALLED_AT=$(shq "$installed_at")")
  kvs+=("MOREHELM_UPDATED_AT=$(shq "$updated_at")")
  merge_env_file "$INSTALL_ENV_FILE" "# MoreHelm install metadata (written by scripts/install/install.sh).
# Informational only; nothing reads these values at run time." \
    "${kvs[@]}"
}

install_node_cli() {
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] install node helper CLI at $NODE_CLI_SCRIPT"
    return 0
  fi
  local script_dir="" src_file=""
  if [ -f "${BASH_SOURCE[0]:-}" ]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  fi
  for cand in "$script_dir/morehelm-node.sh" "$APP_DIR/scripts/install/morehelm-node.sh"; do
    if [ -f "$cand" ]; then src_file="$cand"; break; fi
  done
  if [ -n "$src_file" ]; then
    put_file "$NODE_CLI_SCRIPT" 755 "$(cat "$src_file")"
    return 0
  fi
  local dl_hub="$PAIR_HUB_URL"
  if [ -z "$dl_hub" ] && [ -f "$TUNNEL_ENV_FILE" ]; then
    dl_hub="$(read_env_value "$TUNNEL_ENV_FILE" "MOREHELM_HUB_URL")"
  fi
  dl_hub="${dl_hub%/}"
  if [ -n "$dl_hub" ]; then
    local dl_tmp="$TMP_DIR/morehelm-node.sh"
    if emit_cf_access_curl_config | curl -fsS --retry 2 --connect-timeout 15 --max-time 30 -K - -o "$dl_tmp" "$dl_hub/install/morehelm-node.sh" 2>/dev/null; then
      if grep -q '# MoreHelm node helper CLI' "$dl_tmp"; then
        put_file "$NODE_CLI_SCRIPT" 755 "$(cat "$dl_tmp")"
        return 0
      fi
    fi
    warn "could not download $dl_hub/install/morehelm-node.sh; skipping node helper CLI"
  fi
}

write_configs() {
  step "Writing configuration and launchers"
  write_open_terminal_env
  if [ "$MODE" = "hub" ]; then
    write_hub_env
  fi
  write_launchers
  install_node_cli
  write_install_info
}

prepare_logs() {
  touch_log "open-terminal.log"
  if [ "$MODE" = "hub" ]; then
    touch_log "server.log"
  fi
}

touch_log() {
  log_file="$LOG_DIR/$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] create $log_file (mode 600) if missing"
    return 0
  fi
  if [ ! -e "$log_file" ]; then
    : > "$log_file"
  fi
  chmod 600 "$log_file" 2>/dev/null || true
}

# --------------------------------------------------------------------------
# Service templates
# --------------------------------------------------------------------------
# True when $2 really holds the $1 template this installer can render.
# Sets TEMPLATE_MISMATCH to the reason when it doesn't.
#
# Fetched templates need checking rather than trusting a 200, because the
# likeliest wrong answer isn't an error at all: a hub too old to know the
# /install/ routes has no route to miss with, so its SPA fallback hands back
# index.html and curl -f is perfectly happy. Rendering that would install a
# web page as a systemd unit.
#
# Checking a placeholder or two isn't enough either, and version skew is
# why. A template missing __ENVIRONMENT_LINES__ renders perfectly happily
# into a unit with no HOME and no PATH, and the install reports success on a
# service that won't start properly. The other direction is just as bad: a
# newer hub's template carrying a placeholder this installer has never heard
# of survives rendering, so assert_no_placeholders kills the run at
# service-install time, after uv and Open Terminal have downloaded. So the
# check is the exact set each renderer below substitutes -- no missing, no
# unknown -- and it runs before anything downloads. If you add a placeholder
# to a template, add it here and to the renderer in the same change; the
# test in apps/server/test/docker-runtime-assets.test.ts compares these lists
# against the templates in the repo.
template_looks_right() {
  tl_name="$1"
  tl_path="$2"
  TEMPLATE_MISMATCH=""
  if [ ! -s "$tl_path" ]; then
    TEMPLATE_MISMATCH="it's empty"
    return 1
  fi
  case "$tl_name" in
    launchd.plist.template)
      tl_expected="__ENVIRONMENT_VARIABLES__ __LABEL__ __LOG_PATH__ __PROGRAM_ARGUMENTS__ __THROTTLE_INTERVAL__ __WORKING_DIRECTORY__"
      if ! grep -q '<plist' "$tl_path"; then
        TEMPLATE_MISMATCH="it has no <plist> in it"
        return 1
      fi
      ;;
    systemd.service.template)
      tl_expected="__DESCRIPTION__ __ENVIRONMENT_LINES__ __EXEC_START__ __LOG_PATH__ __WORKING_DIRECTORY__"
      if ! grep -q '^\[Service\]' "$tl_path"; then
        TEMPLATE_MISMATCH="it has no [Service] section"
        return 1
      fi
      ;;
    *) return 1 ;;
  esac
  tl_found="$(grep -oE '__[A-Za-z0-9_]+__' "$tl_path" | sort -u | tr '\n' ' ' || true)"
  tl_found="${tl_found% }"
  if [ "$tl_found" = "$tl_expected" ]; then
    return 0
  fi
  tl_missing=""
  for tl_placeholder in $tl_expected; do
    case " $tl_found " in
      *" $tl_placeholder "*) ;;
      *) tl_missing="$tl_missing $tl_placeholder" ;;
    esac
  done
  tl_unknown=""
  for tl_placeholder in $tl_found; do
    case " $tl_expected " in
      *" $tl_placeholder "*) ;;
      *) tl_unknown="$tl_unknown $tl_placeholder" ;;
    esac
  done
  TEMPLATE_MISMATCH="its placeholders don't match this installer"
  if [ -n "$tl_missing" ]; then
    TEMPLATE_MISMATCH="$TEMPLATE_MISMATCH (missing:$tl_missing)"
  fi
  if [ -n "$tl_unknown" ]; then
    TEMPLATE_MISMATCH="$TEMPLATE_MISMATCH (this installer doesn't know:$tl_unknown)"
  fi
  return 1
}

# True when both templates in $1 match this installer.
templates_in_dir_look_right() {
  for tpl in launchd.plist.template systemd.service.template; do
    if ! template_looks_right "$tpl" "$1/$tpl"; then
      TEMPLATE_MISMATCH="$tpl: $TEMPLATE_MISMATCH"
      return 1
    fi
  done
  return 0
}

# Download both templates from the --hub hub into $TMP_DIR/templates.
# Returns non-zero with HUB_TEMPLATE_PROBLEM set instead of dying, because an
# authenticated gh on this machine can still save the install -- the caller
# decides when there's nothing left to try, and it needs the hub's part of
# the story for the message it dies with.
fetch_templates_from_hub() {
  mkdir -p "$TMP_DIR/templates"
  for tpl in launchd.plist.template systemd.service.template; do
    ft_url="$PAIR_HUB_URL/install/$tpl"
    # No -L: the templates decide what an installed service runs, so they
    # come from the origin the user named or not at all. A hub that wants to
    # redirect this to another host can be named by its real URL instead.
    if ! emit_cf_access_curl_config | curl -fsS --retry 2 --connect-timeout 20 --max-time 60 -K - -o "$TMP_DIR/templates/$tpl" "$ft_url" 2>/dev/null; then
      HUB_TEMPLATE_PROBLEM="the hub at $PAIR_HUB_URL didn't serve $tpl ($ft_url)"
      return 1
    fi
    if ! template_looks_right "$tpl" "$TMP_DIR/templates/$tpl"; then
      HUB_TEMPLATE_PROBLEM="what $ft_url returned isn't a service template this installer can use: $TEMPLATE_MISMATCH (a hub too old to serve them answers unknown paths with its web page, and a redirect isn't followed)"
      return 1
    fi
  done
  return 0
}

# Where the service templates come from, best source first: next to this
# script or in the checkout, then the hub --hub names, then gh api against
# GitHub. The hub comes before gh on purpose. A node install
# piped from the pairing wizard has no checkout and shouldn't need GitHub
# credentials to join a hub that's already serving the installer itself;
# gh stays only for a hub that predates those routes.
ensure_templates() {
  if [ "$TEMPLATES_CHECKED" -eq 1 ]; then
    return 0
  fi
  TEMPLATES_CHECKED=1
  # Piped in over curl, BASH_SOURCE is empty -- bash doesn't set it at all
  # when the script arrives on stdin, which is the same fact the guard at
  # the bottom of this file depends on. There's no directory to look in
  # then, and inventing one from $0 would land on whatever directory the
  # user happened to be standing in, so only a real file counts as "next to
  # this script".
  script_dir=""
  if [ -f "${BASH_SOURCE[0]:-}" ]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  fi
  for candidate in "$script_dir" "$APP_DIR/scripts/install"; do
    [ -n "$candidate" ] || continue
    if [ -f "$candidate/launchd.plist.template" ] && [ -f "$candidate/systemd.service.template" ]; then
      # On disk doesn't mean usable. A script downloaded today can sit beside
      # templates from an older checkout, and taking those on trust is how a
      # service ends up with no environment, or how the run dies at render
      # time. Say so and keep looking; the hub probably has matching ones.
      if templates_in_dir_look_right "$candidate"; then
        TEMPLATE_DIR="$candidate"
        TEMPLATES_AVAILABLE=1
        log "service templates: $candidate"
        return 0
      fi
      LOCAL_TEMPLATE_PROBLEM="the templates in $candidate don't match this installer ($TEMPLATE_MISMATCH)"
      warn "$LOCAL_TEMPLATE_PROBLEM. Looking elsewhere rather than installing a service from them."
    fi
  done
  if [ -n "$PAIR_HUB_URL" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] fetch launchd.plist.template and systemd.service.template from $PAIR_HUB_URL/install/ (the hub serves them, so no gh is needed)"
      return 0
    fi
    if fetch_templates_from_hub; then
      TEMPLATE_DIR="$TMP_DIR/templates"
      TEMPLATES_AVAILABLE=1
      log "service templates: fetched from $PAIR_HUB_URL"
      return 0
    fi
    warn "$HUB_TEMPLATE_PROBLEM. Updating the hub fixes that; trying gh next, in case this machine has it."
  fi
  if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] fetch launchd.plist.template and systemd.service.template from $REPO with gh api"
      return 0
    fi
    mkdir -p "$TMP_DIR/templates"
    for tpl in launchd.plist.template systemd.service.template; do
      if ! gh api "repos/$REPO/contents/scripts/install/$tpl" -H 'Accept: application/vnd.github.raw' > "$TMP_DIR/templates/$tpl" 2>/dev/null \
        && ! gh api "repos/$REPO/contents/morehelm/scripts/install/$tpl" -H 'Accept: application/vnd.github.raw' > "$TMP_DIR/templates/$tpl" 2>/dev/null; then
        die "could not fetch $tpl from $REPO with gh api"
      fi
      if ! template_looks_right "$tpl" "$TMP_DIR/templates/$tpl"; then
        die "what gh api returned for $tpl from $REPO isn't a service template this installer can use: $TEMPLATE_MISMATCH. The checkout and this script are probably from different versions; update both and re-run."
      fi
    done
    TEMPLATE_DIR="$TMP_DIR/templates"
    TEMPLATES_AVAILABLE=1
    log "service templates: fetched from $REPO"
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    warn "service templates were not found next to this script; a real run would fetch them from the --hub hub, or with gh api when no hub was given"
    return 0
  fi
  if [ -n "$HUB_TEMPLATE_PROBLEM" ] || [ -n "$LOCAL_TEMPLATE_PROBLEM" ]; then
    template_problems="$LOCAL_TEMPLATE_PROBLEM"
    if [ -n "$HUB_TEMPLATE_PROBLEM" ]; then
      if [ -n "$template_problems" ]; then
        template_problems="$template_problems; $HUB_TEMPLATE_PROBLEM"
      else
        template_problems="$HUB_TEMPLATE_PROBLEM"
      fi
    fi
    die "couldn't get service templates that match this installer, so there's nothing to install a service from: $template_problems, and this machine has no authenticated gh to fall back on. Update the hub (its image or checkout needs scripts/install/) and re-run this same command, or run the installer from a current repository checkout, or install and authenticate gh. Nothing was downloaded or installed as a service yet, and re-running is safe."
  fi
  die "service templates were not found next to this script, and no --hub was given to fetch them from. Re-run with --hub <hub base URL> (the pairing wizard's command already includes it), run the installer from a repository checkout (git clone --depth 1 https://github.com/$REPO.git ~/.morehelm/src && bash ~/.morehelm/src/scripts/install/install.sh), or install and authenticate gh."
}

render_launchd_plist() {
  rl_label="$1"
  rl_workdir="$2"
  rl_logpath="$3"
  shift 3
  rl_args=""
  for rl_arg in "$@"; do
    rl_args="${rl_args}    <string>$(xml_escape "$rl_arg")</string>
"
  done
  rl_env="    <key>HOME</key>
    <string>$(xml_escape "$HOME")</string>
    <key>PATH</key>
    <string>$(xml_escape "$SERVICE_PATH")</string>
"
  if [ -n "${LANG:-}" ]; then
    rl_env="${rl_env}    <key>LANG</key>
    <string>$(xml_escape "$LANG")</string>
"
  fi
  rl_tpl="$(cat "$TEMPLATE_DIR/launchd.plist.template")"
  rl_out="${rl_tpl//__LABEL__/$(xml_escape "$rl_label")}"
  rl_out="${rl_out//__WORKING_DIRECTORY__/$(xml_escape "$rl_workdir")}"
  rl_out="${rl_out//__LOG_PATH__/$(xml_escape "$rl_logpath")}"
  rl_out="${rl_out//__THROTTLE_INTERVAL__/10}"
  rl_out="${rl_out//__PROGRAM_ARGUMENTS__/$rl_args}"
  rl_out="${rl_out//__ENVIRONMENT_VARIABLES__/$rl_env}"
  printf '%s\n' "$rl_out"
}

render_systemd_unit() {
  rs_description="$1"
  rs_workdir="$2"
  rs_logpath="$3"
  shift 3
  rs_exec=""
  for rs_arg in "$@"; do
    rs_exec="$rs_exec $(systemd_quote "$rs_arg")"
  done
  rs_exec="${rs_exec# }"
  rs_env="Environment=\"HOME=$(systemd_escape "$HOME")\"
Environment=\"PATH=$(systemd_escape "$SERVICE_PATH")\""
  if [ -n "${LANG:-}" ]; then
    rs_env="$rs_env
Environment=\"LANG=$(systemd_escape "$LANG")\""
  fi
  rs_tpl="$(cat "$TEMPLATE_DIR/systemd.service.template")"
  rs_out="${rs_tpl//__DESCRIPTION__/$(systemd_escape "$rs_description")}"
  rs_out="${rs_out//__WORKING_DIRECTORY__/$(systemd_escape "$rs_workdir")}"
  rs_out="${rs_out//__LOG_PATH__/$(systemd_escape "$rs_logpath")}"
  rs_out="${rs_out//__EXEC_START__/$rs_exec}"
  rs_out="${rs_out//__ENVIRONMENT_LINES__/$rs_env}"
  printf '%s\n' "$rs_out"
}

# --------------------------------------------------------------------------
# Service installation
# --------------------------------------------------------------------------
launchd_install() {
  li_label="$1"
  li_workdir="$2"
  li_logpath="$3"
  shift 3
  li_plist="$LAUNCHD_DIR/$li_label.plist"
  step "Installing launchd user agent $li_label"
  if [ "$TEMPLATES_AVAILABLE" -eq 0 ]; then
    log "[dry-run] would render $li_plist from a fetched service template"
  else
    li_rendered="$(render_launchd_plist "$li_label" "$li_workdir" "$li_logpath" "$@")"
    assert_no_placeholders "launchd plist" "$li_rendered"
    if command -v plutil >/dev/null 2>&1; then
      printf '%s\n' "$li_rendered" > "$TMP_DIR/check.plist"
      if ! plutil -lint -s "$TMP_DIR/check.plist" >/dev/null 2>&1; then
        die "internal error: the rendered launchd plist for $li_label is not valid"
      fi
    fi
    put_file "$li_plist" 644 "$li_rendered"
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] launchctl bootout gui/$(id -u)/$li_label (only if already loaded)"
    log "[dry-run] launchctl bootstrap gui/$(id -u) $li_plist"
    log "[dry-run] launchctl enable gui/$(id -u)/$li_label"
    return 0
  fi
  if launchctl print "gui/$(id -u)/$li_label" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$li_label" >/dev/null 2>&1 || true
  fi
  if ! launchctl bootstrap "gui/$(id -u)" "$li_plist" >/dev/null 2>&1; then
    if ! launchctl load -w "$li_plist" >/dev/null 2>&1; then
      SERVICE_WARN=1
      warn "could not load $li_label in this session. From a desktop login session run:"
      warn "  launchctl bootstrap gui/$(id -u) $(shq "$li_plist")"
      return 0
    fi
  fi
  launchctl enable "gui/$(id -u)/$li_label" >/dev/null 2>&1 || true
  log "loaded $li_label"
}

systemd_install() {
  si_unit="$1"
  si_description="$2"
  si_workdir="$3"
  si_logpath="$4"
  shift 4
  si_unit_path="$SYSTEMD_DIR/$si_unit"
  step "Installing systemd user unit $si_unit"
  if [ "$TEMPLATES_AVAILABLE" -eq 0 ]; then
    log "[dry-run] would render $si_unit_path from a fetched service template"
  else
    si_rendered="$(render_systemd_unit "$si_description" "$si_workdir" "$si_logpath" "$@")"
    assert_no_placeholders "systemd unit" "$si_rendered"
    if ! printf '%s\n' "$si_rendered" | grep -q '^\[Service\]'; then
      die "internal error: the rendered systemd unit for $si_unit has no [Service] section"
    fi
    put_file "$si_unit_path" 644 "$si_rendered"
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] systemctl --user daemon-reload"
    log "[dry-run] systemctl --user enable --now $si_unit"
    return 0
  fi
  if ! systemctl --user daemon-reload >/dev/null 2>&1; then
    SERVICE_WARN=1
    warn "systemctl --user is unavailable in this session (no user D-Bus). Log in on the desktop, then run:"
    warn "  systemctl --user daemon-reload && systemctl --user enable --now $si_unit"
    return 0
  fi
  if systemctl --user is-active --quiet "$si_unit"; then
    if systemctl --user restart "$si_unit" >/dev/null 2>&1; then
      log "restarted $si_unit"
    else
      SERVICE_WARN=1
      warn "could not restart $si_unit; run: systemctl --user restart $si_unit"
    fi
  else
    if systemctl --user enable --now "$si_unit" >/dev/null 2>&1; then
      log "enabled and started $si_unit"
    else
      SERVICE_WARN=1
      warn "could not start $si_unit; run: systemctl --user enable --now $si_unit"
    fi
  fi
}

install_services() {
  if [ "$DO_SERVICES" -eq 0 ]; then
    step "Skipping service installation (--no-services)"
    log "start Open Terminal manually: $(shq "$TERMINAL_LAUNCHER")"
    if [ "$MODE" = "hub" ]; then
      log "start the MoreHelm server manually: $(shq "$SERVER_LAUNCHER")"
    fi
    return 0
  fi
  ensure_templates
  cleanup_stale_open_terminal_container
  if [ "$DRY_RUN" -eq 0 ]; then
    free_terminal_port
  fi
  if [ "$OS" = "macos" ]; then
    launchd_install "$TERMINAL_LABEL" "$HOME" "$LOG_DIR/open-terminal.log" /bin/bash "$TERMINAL_LAUNCHER"
    if [ "$MODE" = "hub" ]; then
      launchd_install "$HUB_LABEL" "$APP_DIR" "$LOG_DIR/server.log" /bin/bash "$SERVER_LAUNCHER"
    fi
  else
    systemd_install "$TERMINAL_UNIT" "Open Terminal (MoreHelm device host)" "$HOME" "$LOG_DIR/open-terminal.log" /bin/bash "$TERMINAL_LAUNCHER"
    if [ "$MODE" = "hub" ]; then
      systemd_install "$HUB_UNIT" "MoreHelm server (hub)" "$APP_DIR" "$LOG_DIR/server.log" /bin/bash "$SERVER_LAUNCHER"
    fi
  fi
}

# --------------------------------------------------------------------------
# Health probe and summary
# --------------------------------------------------------------------------
wait_for_http() {
  wf_url="$1"
  wf_attempts="$2"
  wf_i=0
  while [ "$wf_i" -lt "$wf_attempts" ]; do
    if curl -fsS --max-time 2 "$wf_url" >/dev/null 2>&1; then
      return 0
    fi
    wf_i=$((wf_i + 1))
    sleep 1
  done
  return 1
}

# Address to probe for a service bound to $1 (wildcards answer on loopback;
# IPv6 literals are bracketed for HTTP URLs).
probe_host() {
  case "$1" in
    0.0.0.0|::|'') printf '%s' "127.0.0.1" ;;
    '['*) printf '%s' "$1" ;;
    *:*) printf '[%s]' "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

# HTTP status of an authenticated request: 000 when nothing answers. The key
# goes to curl on stdin, never on a command line, and never through a proxy.
terminal_key_status() {
  printf 'header = "Authorization: Bearer %s"\n' "$(json_escape "$API_KEY")" |
    curl -s -o /dev/null -w '%{http_code}' --max-time 20 --noproxy '*' -K - \
      "http://$(probe_host "$TERMINAL_BIND"):$TERMINAL_PORT/agents" 2>/dev/null || true
}

# 404: an Open Terminal too old to have the route cannot be asked.
terminal_key_accepted() {
  case "$1" in 2??|404) return 0 ;; *) return 1 ;; esac
}

port_listener_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -t -iTCP:"$TERMINAL_PORT" -sTCP:LISTEN 2>/dev/null || true
  else
    ss -ltnpH "sport = :$TERMINAL_PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 || true
  fi
}

# Another Open Terminal (the desktop app starts one with its own key) would keep
# the port, and the new service could not start.
free_terminal_port() {
  ftp_status="$(terminal_key_status)"
  if [ "$ftp_status" = "000" ] || terminal_key_accepted "$ftp_status"; then
    return 0
  fi
  ftp_busy="Port $TERMINAL_PORT is used by another program. Stop it, or re-run with --terminal-port <port>."
  ftp_stopped=0
  for ftp_pid in $(port_listener_pids); do
    case "$(ps -p "$ftp_pid" -o command= 2>/dev/null)" in
      *open-terminal*)
        kill "$ftp_pid" 2>/dev/null || die "$ftp_busy"
        log "stopped an Open Terminal (pid $ftp_pid) that used another key on port $TERMINAL_PORT"
        ftp_stopped=1
        ;;
    esac
  done
  [ "$ftp_stopped" -eq 1 ] || die "$ftp_busy"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    # launchd restarts a stopped service at once, and it then has the new key.
    ftp_status="$(terminal_key_status)"
    if [ "$ftp_status" = "000" ] || terminal_key_accepted "$ftp_status"; then
      return 0
    fi
    sleep 1
  done
  die "$ftp_busy"
}

# Fails unless the Open Terminal on the port accepts this install's key. A hub
# that only got no answer warns and returns 1: its summary still has to print.
verify_terminal_key() {
  vtk_i=0
  while :; do
    vtk_status="$(terminal_key_status)"
    terminal_key_accepted "$vtk_status" && return 0
    case "$vtk_status" in
      401|403) die "The Open Terminal on port $TERMINAL_PORT refuses this install's key, so another one holds the port. Stop it, then re-run the installer." ;;
    esac
    vtk_i=$((vtk_i + 1))
    [ "$vtk_i" -lt "$1" ] || break
    sleep 1
  done
  vtk_msg="Open Terminal did not answer on port $TERMINAL_PORT (HTTP $vtk_status). Check ${LOG_DIR:-the log directory}/open-terminal.log, then re-run the installer."
  [ "${MODE:-}" = "hub" ] || die "$vtk_msg"
  warn "$vtk_msg"
  return 1
}

probe_services() {
  if [ "$DO_SERVICES" -eq 0 ]; then
    log "skipping the health probe (services were not installed)"
    return 0
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] wait for GET http://$(probe_host "$TERMINAL_BIND"):$TERMINAL_PORT/health"
    if [ "$MODE" = "hub" ]; then
      log "[dry-run] wait for GET http://$(probe_host "$HUB_HOST"):$HUB_PORT/health"
    fi
    return 0
  fi
  if [ "$SERVICE_WARN" -ne 0 ]; then
    warn "skipping the health probe because a service could not be started in this session"
    return 0
  fi
  step "Waiting for services"
  terminal_probe_host="$(probe_host "$TERMINAL_BIND")"
  terminal_wait_secs=30
  if [ "$SANDBOX_EFFECTIVE_BACKEND" = "container" ]; then
    terminal_wait_secs=120
  fi
  if verify_terminal_key "$terminal_wait_secs"; then
    ok "Open Terminal is answering on http://$terminal_probe_host:$TERMINAL_PORT"
  fi
  if [ "$MODE" = "hub" ]; then
    hub_probe_host="$(probe_host "$HUB_HOST")"
    if wait_for_http "http://$hub_probe_host:$HUB_PORT/health" 60; then
      ok "MoreHelm is answering on http://$hub_probe_host:$HUB_PORT"
    else
      warn "MoreHelm did not answer on port $HUB_PORT within 60s; check $LOG_DIR/server.log"
    fi
  fi
}

service_summary() {
  if [ "$DO_SERVICES" -eq 0 ]; then
    printf '  services      not installed (--no-services)\n'
    printf '  start         %s\n' "$(shq "$TERMINAL_LAUNCHER")"
    if [ "$MODE" = "hub" ]; then
      printf '                %s\n' "$(shq "$SERVER_LAUNCHER")"
    fi
    return 0
  fi
  if [ "$OS" = "macos" ]; then
    if [ "$MODE" = "hub" ]; then
      printf '  hub status    launchctl print gui/%s/%s\n' "$(id -u)" "$HUB_LABEL"
      printf '  hub restart   launchctl kickstart -k gui/%s/%s\n' "$(id -u)" "$HUB_LABEL"
      printf '  hub logs      tail -n 100 %s\n' "$LOG_DIR/server.log"
    fi
    printf '  device status launchctl print gui/%s/%s\n' "$(id -u)" "$TERMINAL_LABEL"
    printf '  device restart launchctl kickstart -k gui/%s/%s\n' "$(id -u)" "$TERMINAL_LABEL"
    printf '  device logs   tail -n 100 %s\n' "$LOG_DIR/open-terminal.log"
    printf '  node helper   %s status|doctor|logs|restart\n' "$NODE_CLI_SCRIPT"
  else
    if [ "$MODE" = "hub" ]; then
      printf '  hub status    systemctl --user status %s\n' "$HUB_UNIT"
      printf '  hub restart   systemctl --user restart %s\n' "$HUB_UNIT"
      printf '  hub logs      tail -n 100 %s\n' "$LOG_DIR/server.log"
    fi
    printf '  device status systemctl --user status %s\n' "$TERMINAL_UNIT"
    printf '  device restart systemctl --user restart %s\n' "$TERMINAL_UNIT"
    printf '  device logs   tail -n 100 %s\n' "$LOG_DIR/open-terminal.log"
    printf '  node helper   %s status|doctor|logs|restart\n' "$NODE_CLI_SCRIPT"
  fi
}

print_summary() {
  step "Done"
  if [ "$MODE" = "hub" ]; then
    local source_line
    if [ -n "$SOURCE_RAW" ]; then
      source_line="$SOURCE_DIR"
    else
      source_line="$SRC_DIR (repository, branch $BRANCH)"
    fi
    cat <<EOF

  ${C_BOLD}MoreHelm hub installed.${C_RESET}

  mode            hub (MoreHelm server + Open Terminal on this machine)
  prefix          $PREFIX
  web UI          $HUB_URL
  device base URL $DEVICE_URL
  sandbox         $SANDBOX_MODE (backend: $SANDBOX_EFFECTIVE_BACKEND, network: $SANDBOX_NETWORK${SANDBOX_ROOT:+, root: $SANDBOX_ROOT})
  API token       stored in $OT_ENV_FILE (mode 600; not printed - it is a secret)
  source          $source_line
  app             $APP_DIR
  data            $DATA_DIR  (DATABASE_URL=pglite://$DATA_DIR)
  config          $HUB_ENV_FILE
  logs            $LOG_DIR

  services:
$(service_summary)
EOF
    if [ "$SHOW_SETUP_TOKEN" -eq 1 ]; then
      cat <<EOF

  First-run setup token (shown once): $SETUP_TOKEN
  Open $HUB_URL, choose Create account, and paste this into Setup token.
  The first account becomes the owner; public registration stays disabled.
EOF
    fi
    cat <<EOF

  Next steps:
  1. Open $HUB_URL and sign in, or create the first account if none exists.
     If prompted for a setup token that is not shown above, retrieve
     MOREHELM_SETUP_TOKEN from $HUB_ENV_FILE; it is not echoed on re-runs.
  2. In the Devices panel (left sidebar; owners/admins), complete and save the
     new-device form: name "This machine", kind "open-terminal", base URL
     $DEVICE_URL, token = the API token stored in $OT_ENV_FILE. Select that Open Terminal
     device, then use its Terminal, Files, Browser and Desktop panes. The
     legacy local terminal is disabled by default.
  3. Phone/laptop access: install Tailscale on both machines (this installer
     does not), run \`tailscale serve --bg $HUB_PORT\` for HTTPS, then re-run
     with \`--public-url=https://<this-host>.<tailnet>.ts.net\`. Or expose the
     hub through your own Cloudflare Tunnel and re-run with
     \`--public-url=https://<tunnel-hostname>\` instead (see
     docs/cloudflare-tunnel.md). On a loopback hub this also sets
     TRUST_PROXY=loopback; other proxy settings are kept.
  4. More device machines: run the one-command install with \`--mode node\` on
     that computer, then register the URL/token it prints in the Devices panel.
  5. Safe production update (with backup and automatic rollback):
     bash "$APP_DIR/scripts/update/update.sh"
     Backups remain in $PREFIX/backups. Details: scripts/update/README.md.
     Installer repair/configuration and uninstall: scripts/install/README.md.

EOF
    return 0
  fi
  if [ "$EFFECTIVE_TRANSPORT" = "tunnel" ]; then
    cat <<EOF

  ${C_BOLD}Open Terminal installed as a MoreHelm device host (Outbound Tunnel).${C_RESET}

  mode            node (outbound tunnel — zero inbound ports or client VPN)
  prefix          $PREFIX
  local bind      $TERMINAL_BIND:$TERMINAL_PORT (loopback only)
  hub URL         ${PAIR_HUB_URL:-not set}
  sandbox         $SANDBOX_MODE (backend: $SANDBOX_EFFECTIVE_BACKEND, network: $SANDBOX_NETWORK${SANDBOX_ROOT:+, root: $SANDBOX_ROOT})
  tunnel config   $ETC_DIR/tunnel.env (key stored in $PREFIX/tunnel.key, mode 600)
  logs            $LOG_DIR/open-terminal.log

  services:
$(service_summary)

  Next steps:
  1. If this install printed "Paired with ..." or configured outbound tunnel
     credentials above, this computer is connecting out to your hub now and
     will appear in Devices with a Tunnel badge.
  2. If pairing failed (for example, an expired code), create a new pairing
     code or use Switch to Tunnel / Rotate tunnel key in the hub's Devices
     panel and re-run the generated command.
  3. This machine's local Open Terminal API key stays strictly on this
     computer and never leaves 127.0.0.1:$TERMINAL_PORT.

EOF
    return 0
  fi
  cat <<EOF

  ${C_BOLD}Open Terminal installed as a MoreHelm device host.${C_RESET}

  mode            node (device host only)
  prefix          $PREFIX
  device base URL $DEVICE_URL
  sandbox         $SANDBOX_MODE (backend: $SANDBOX_EFFECTIVE_BACKEND, network: $SANDBOX_NETWORK${SANDBOX_ROOT:+, root: $SANDBOX_ROOT})
  API token       stored in $OT_ENV_FILE (mode 600; not printed - it is a secret)
  pairing string  $(pairing_string)
                  (SECRET: the pairing string contains the API token —
                  treat it like a password and do not share it)
  config          $OT_ENV_FILE
  logs            $LOG_DIR/open-terminal.log

  services:
$(service_summary)

  Next steps:
  1. If this install printed "Paired with ..." above, the device is already
     registered on the hub — skip this step. Otherwise, on the MoreHelm
     hub an owner/admin opens Devices, chooses "Pair a new node" and pastes
     the pairing string above — or completes the manual form: name
     "<this host>", kind "open-terminal", base URL $DEVICE_URL,
     token = the API token stored in $OT_ENV_FILE. Select this Open Terminal device to use
     Terminal, Files, Browser and Desktop.
  2. The launcher binds $TERMINAL_BIND:$TERMINAL_PORT. If the hub runs on
     another machine it cannot reach 127.0.0.1: re-run this installer with
     \`--terminal-bind <tailnet-ip>\` (or 0.0.0.0 behind a firewall/ACL) and use
     the address it prints, or expose port $TERMINAL_PORT with \`tailscale serve\`.
  3. This machine as a hub too: re-run with \`--mode hub\`.
  4. Node installs contain no hub authentication secrets. Repair/reconfigure
     with this installer; see scripts/install/README.md for paths/uninstall.

EOF
}

print_agent_hint() {
  if [ -n "$OPENCODE_BIN" ] || [ "$SANDBOX_EFFECTIVE_BACKEND" = "container" ]; then
    return 0
  fi
  warn "OpenCode could not be set up, so this device can open terminals and files but cannot run the agent yet."
  cat <<EOF
    Check the messages above and re-run this installer, or with Node.js run:
      npm install -g @opencode/cli@$OPENCODE_VERSION
    then re-run this installer so Open Terminal can find it.

EOF
}

# --------------------------------------------------------------------------
# Hub pairing (node mode)
# --------------------------------------------------------------------------
# Minimal JSON string escaping for installer-generated values.
json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

node_display_name() {
  hostname 2>/dev/null | cut -d. -f1
}

# Map effective backend name to the hub API schema ('auto' | 'container' | 'os-native').
sandbox_schema_backend() {
  case "$SANDBOX_EFFECTIVE_BACKEND" in
    container) printf '%s' "container" ;;
    seatbelt|bwrap) printf '%s' "os-native" ;;
    *) printf '%s' "$SANDBOX_BACKEND" ;;
  esac
}

sandbox_policy_json() {
  local sb_backend_schema
  sb_backend_schema="$(sandbox_schema_backend)"
  if [ "$SANDBOX_MODE" != "none" ] && [ -n "$SANDBOX_ROOT" ]; then
    printf '{"mode":"%s","backend":"%s","network":"%s","workspaceRoot":"%s"}' \
      "$(json_escape "$SANDBOX_MODE")" \
      "$(json_escape "$sb_backend_schema")" \
      "$(json_escape "$SANDBOX_NETWORK")" \
      "$(json_escape "$SANDBOX_ROOT")"
  else
    printf '{"mode":"%s","backend":"%s","network":"%s"}' \
      "$(json_escape "$SANDBOX_MODE")" \
      "$(json_escape "$sb_backend_schema")" \
      "$(json_escape "$SANDBOX_NETWORK")"
  fi
}

# A self-contained registration blob the user can paste into the hub's
# Devices panel instead of filling the form (the wizard decodes it).
pairing_string() {
  local payload
  payload="{\"v\":1,\"name\":\"$(json_escape "$(node_display_name)")\",\"baseUrl\":\"$(json_escape "$DEVICE_URL")\",\"token\":\"$(json_escape "$API_KEY")\",\"sandbox\":$(sandbox_policy_json)}"
  printf 'morehelm-pair:%s' "$(printf '%s' "$payload" | base64 | tr -d '\n')"
}

ensure_node_tunnel_client() {
  [ "$MODE" = "node" ] && [ "$EFFECTIVE_TRANSPORT" = "tunnel" ] || return 0
  step "Preparing outbound reverse-tunnel client (node-tunnel.mjs)"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] ensure Node.js 24+ and install $TUNNEL_CLIENT_SCRIPT (from checkout or $PAIR_HUB_URL/install/node-tunnel.mjs)"
    return 0
  fi
  ensure_node >/dev/null
  local script_dir="" src_file=""
  if [ -f "${BASH_SOURCE[0]:-}" ]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  fi
  for cand in "$script_dir/node-tunnel.mjs" "$APP_DIR/scripts/install/node-tunnel.mjs"; do
    if [ -f "$cand" ]; then src_file="$cand"; break; fi
  done
  if [ -n "$src_file" ]; then
    cp -f "$src_file" "$TUNNEL_CLIENT_SCRIPT"
    chmod 755 "$TUNNEL_CLIENT_SCRIPT"
    log "installed $TUNNEL_CLIENT_SCRIPT from $src_file"
    return 0
  fi
  local dl_hub="$PAIR_HUB_URL"
  if [ -z "$dl_hub" ] && [ -f "$TUNNEL_ENV_FILE" ]; then
    dl_hub="$(sed -n 's/^[[:space:]]*MOREHELM_HUB_URL[[:space:]]*=[[:space:]]*//p' "$TUNNEL_ENV_FILE" | head -n 1 | tr -d "\"'\r\n")"
  fi
  dl_hub="${dl_hub%/}"
  [ -n "$dl_hub" ] || die "node-tunnel.mjs not found locally and --hub was not provided"
  local dl_tmp="$TMP_DIR/node-tunnel.mjs"
  if ! emit_cf_access_curl_config | curl -fsS --retry 2 --connect-timeout 20 --max-time 60 -K - -o "$dl_tmp" "$dl_hub/install/node-tunnel.mjs" 2>/dev/null; then
    die "could not download $dl_hub/install/node-tunnel.mjs (update the hub to support outbound tunnels)"
  fi
  if ! grep -q 'createNodeTunnelClient' "$dl_tmp"; then
    die "$dl_hub/install/node-tunnel.mjs did not return a valid tunnel client script"
  fi
  cp -f "$dl_tmp" "$TUNNEL_CLIENT_SCRIPT"
  chmod 755 "$TUNNEL_CLIENT_SCRIPT"
  log "installed $TUNNEL_CLIENT_SCRIPT from $dl_hub"
}

write_tunnel_credentials() {
  local dev_id="$1"
  local tok="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] write mode-600 $TUNNEL_KEY_FILE and $TUNNEL_ENV_FILE for device $dev_id -> $PAIR_HUB_URL"
    return 0
  fi
  rm -f "$PREFIX/tunnel.revoked"
  printf '%s' "$tok" | write_file "$TUNNEL_KEY_FILE" 600
  printf '%s' "$API_KEY" | write_file "$PREFIX/open-terminal.key" 600
  local kvs=()
  kvs+=("MOREHELM_HUB_URL=$(shq "$PAIR_HUB_URL")")
  kvs+=("MOREHELM_DEVICE_ID=$(shq "$dev_id")")
  kvs+=("MOREHELM_OPEN_TERMINAL_PORT=$(shq "$TERMINAL_PORT")")
  kvs+=("MOREHELM_TUNNEL_KEY_FILE=$(shq "$TUNNEL_KEY_FILE")")
  kvs+=("MOREHELM_OPEN_TERMINAL_KEY_FILE=$(shq "$PREFIX/open-terminal.key")")
  if [ -n "$CF_ACCESS_CLIENT_ID" ] && [ -n "$CF_ACCESS_CLIENT_SECRET" ]; then
    kvs+=("CF_ACCESS_CLIENT_ID=$(shq "$CF_ACCESS_CLIENT_ID")")
    kvs+=("CF_ACCESS_CLIENT_SECRET=$(shq "$CF_ACCESS_CLIENT_SECRET")")
  fi
  merge_env_file "$TUNNEL_ENV_FILE" "# MoreHelm outbound reverse-tunnel configuration (mode 600).
# Generated by scripts/install/install.sh. Secrets never enter CLI arguments." \
    "${kvs[@]}"
}

# A per-install secret so re-running the installer updates the existing device row instead of duplicating it.
node_machine_id() {
  local id_file="$PREFIX/etc/machine.id"
  if [ -r "$id_file" ]; then
    local saved
    saved="$(tr -d ' \t\r\n' < "$id_file" 2>/dev/null || true)"
    if [ -n "$saved" ]; then
      printf '%s' "$saved"
      return 0
    fi
  fi
  # Random on purpose: the hub lets whoever holds it replace this device.
  local candidate
  candidate="$(od -An -N24 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || true)"
  if [ -n "$candidate" ]; then
    mkdir -p "$PREFIX/etc" 2>/dev/null || true
    (umask 077 && printf '%s\n' "$candidate" > "$id_file") 2>/dev/null || true
    printf '%s' "$candidate"
  fi
}

# With --pair-code, exchange the one-time code for a device row on the hub.
# Failure never fails the install: the summary's pairing string is the
# fallback, exactly like copying the URL/token by hand.
register_with_hub() {
  [ "$MODE" = "node" ] && [ -n "$PAIR_CODE" ] || return 0
  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$EFFECTIVE_TRANSPORT" = "tunnel" ]; then
      log "[dry-run] POST $PAIR_HUB_URL/api/pair/claim (transport=tunnel) and save mode-600 $TUNNEL_KEY_FILE + $TUNNEL_ENV_FILE"
    else
      log "[dry-run] POST $PAIR_HUB_URL/api/pair/claim with the pairing code, this host's name, $DEVICE_URL, sandbox policy, and the API token"
    fi
    return 0
  fi
  # A service that did not start was never checked, so its key may not be the one in use.
  if [ "$SERVICE_WARN" -ne 0 ]; then
    warn "not pairing: Open Terminal was not started. Start it, then paste the pairing string from the summary into the hub's Devices panel."
    return 0
  fi
  # The body goes through a private file: other programs can read command-line arguments.
  local payload payload_file resp_file claim_ok=0 machine_id machine_field=""
  payload_file="$TMP_DIR/pair-claim-request.json"
  resp_file="$TMP_DIR/pair-claim-response.json"
  machine_id="$(node_machine_id)"
  if [ -n "$machine_id" ]; then
    machine_field=",\"machineId\":\"$(json_escape "$machine_id")\""
  fi
  if [ "$EFFECTIVE_TRANSPORT" = "tunnel" ]; then
    payload="{\"$CLAIM_FIELD\":\"$(json_escape "$PAIR_CODE")\",\"name\":\"$(json_escape "$(node_display_name)")\",\"transport\":\"tunnel\",\"sandbox\":$(sandbox_policy_json)${machine_field}}"
    (umask 077 && printf '%s' "$payload" > "$payload_file")
    emit_cf_access_curl_config | curl -fsS -m 20 -K - -X POST "$PAIR_HUB_URL/api/pair/claim" -H 'content-type: application/json' --data-binary "@$payload_file" -o "$resp_file" 2>/dev/null && claim_ok=1
    rm -f "$payload_file"
    if [ "$claim_ok" -eq 1 ]; then
      local claimed_id claimed_tok node_exec
      node_exec="${NODE_BIN:-$(command -v node || true)}"
      claimed_id="$("$node_exec" -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.deviceId||""));' "$resp_file" 2>/dev/null || true)"
      claimed_tok="$("$node_exec" -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.tunnelToken||""));' "$resp_file" 2>/dev/null || true)"
      rm -f "$resp_file"
      if [ -n "$claimed_id" ] && [ -n "$claimed_tok" ]; then
        write_tunnel_credentials "$claimed_id" "$claimed_tok"
        install_services
        PAIRED=1
        log "Paired with $PAIR_HUB_URL (outbound tunnel) — this device now appears in the hub's Devices panel as \"$(node_display_name)\"."
        return 0
      fi
    fi
    rm -f "$resp_file"
    warn "could not pair with $PAIR_HUB_URL in tunnel mode (unreachable from here, or the code expired)."
    return 0
  fi
  payload="{\"$CLAIM_FIELD\":\"$(json_escape "$PAIR_CODE")\",\"name\":\"$(json_escape "$(node_display_name)")\",\"baseUrl\":\"$(json_escape "$DEVICE_URL")\",\"token\":\"$(json_escape "$API_KEY")\",\"sandbox\":$(sandbox_policy_json)${machine_field}}"
  (umask 077 && printf '%s' "$payload" > "$payload_file")
  emit_cf_access_curl_config | curl -fsS -m 20 -K - -X POST "$PAIR_HUB_URL/api/pair/claim" -H 'content-type: application/json' --data-binary "@$payload_file" >/dev/null 2>&1 && claim_ok=1
  rm -f "$payload_file"
  if [ "$claim_ok" -eq 1 ]; then
    PAIRED=1
    log "Paired with $PAIR_HUB_URL — this device now appears in the hub's Devices panel as \"$(node_display_name)\"."
  else
    warn "could not pair with $PAIR_HUB_URL (unreachable from here, or the code expired). The install itself succeeded — paste the pairing string from the summary into the hub's Devices panel instead."
  fi
}

# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------
main() {
  parse_args "$@"
  validate_args
  resolve_prefix
  detect_existing_hub
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/morehelm-install.XXXXXX")"
  trap cleanup EXIT
  preflight
  prompt_hub_setup
  maybe_autobind_node_terminal
  ensure_dirs
  if [ "$MODE" = "hub" ]; then
    ensure_node
    sync_source
    build_morehelm
  fi
  # Resolve the service templates before downloading anything. They're the
  # one repo file a node install can't do without, and a hub too old to
  # serve them should say so now, not after uv and Open Terminal have
  # landed and half the pairing code's ten minutes are gone.
  if [ "$DO_SERVICES" -eq 1 ]; then
    ensure_templates
  fi
  ensure_uv
  install_open_terminal
  ensure_opencode
  ensure_agents
  ensure_node_tunnel_client
  ensure_api_key
  if [ "$MODE" = "hub" ]; then
    ensure_hub_secrets
  fi
  build_service_path
  resolve_urls
  write_configs
  if [ "$MODE" = "node" ] && [ "$EFFECTIVE_TRANSPORT" = "tunnel" ] && [ -n "$TUNNEL_DEVICE_ID" ] && [ -n "$TUNNEL_TOKEN" ]; then
    write_tunnel_credentials "$TUNNEL_DEVICE_ID" "$TUNNEL_TOKEN"
  fi
  prepare_logs
  install_services
  probe_services
  register_with_hub
  print_summary
  print_agent_hint
}

# Run unless somebody sourced this file to get at its functions.
#
# The obvious spelling of that check -- BASH_SOURCE[0] equals $0 -- is wrong
# here, and it was wrong in the worst available way. Bash leaves BASH_SOURCE
# empty when the script arrives on stdin, so the pairing wizard's exact
# command, `curl -fsSL <hub>/install.sh | bash -s -- --mode node ...`,
# defined every function, reached this line, decided it had been sourced,
# and exited 0 having printed and installed nothing at all. A 404 at least
# tells you something went wrong. Sourcing is the only case where
# BASH_SOURCE[0] is set and differs from $0, so that's the case to skip.
if [ -z "${BASH_SOURCE[0]:-}" ] || [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
