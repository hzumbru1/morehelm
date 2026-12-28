#!/usr/bin/env bash
# Safely update one per-user MoreHelm hub on macOS or Linux.
# This script does not install MoreHelm or modify its service definitions.
set -Eeuo pipefail

HUB_LABEL="dev.morehelm.server"
HUB_UNIT="morehelm-server.service"
TERMINAL_LABEL="dev.morehelm.open-terminal"
TERMINAL_UNIT="morehelm-open-terminal.service"
DRY_RUN=0
NO_PULL=0
PREFIX_RAW="${MOREHELM_PREFIX:-$HOME/.morehelm}"
SOURCE_RAW="${MOREHELM_SOURCE:-}"
HEALTH_TIMEOUT="${MOREHELM_HEALTH_TIMEOUT:-60}"

PREFIX=""
SOURCE_DIR=""
APP_DIR=""
HUB_ENV=""
BACKUP_ROOT=""
BACKUP_DIR=""
LOCK_DIR=""
LOCK_HELD=0
NODE_BIN=""
NPM_BIN=""
CURL_BIN=""
PG_DUMP_BIN=""
PG_RESTORE_BIN=""
OS=""
OLD_COMMIT=""
OLD_BRANCH=""
NEW_COMMIT=""
DATABASE_URL=""
DB_KIND=""
PGLITE_DIR=""
ENV_PORT=""
ENV_DATABASE_URL=""
DECODED_ENV=""
HEALTH_URL=""
SERVER_STOPPED=0
ROLLBACK_NEEDED=0
ROLLBACK_RUNNING=0

step() { printf '\n==> %s\n' "$*"; }
log() { printf '    %s\n' "$*"; }
warn() { printf '    WARNING: %s\n' "$*" >&2; }
die() {
  printf '    ERROR: %s\n' "$*" >&2
  exit 1
}
plan() { printf '    [dry-run] %s\n' "$*"; }

usage() {
  cat <<'USAGE'
MoreHelm production updater for macOS and Linux

Usage:
  update.sh [--prefix DIR] [--source DIR] [--dry-run] [--no-pull]

Options:
  --prefix DIR  Existing per-user installation (default: ~/.morehelm).
  --source DIR  Existing repository checkout (default: <prefix>/src).
                Expects apps/server/package.json under <source> (or legacy <source>/morehelm).
  --dry-run     Print all actions without changing files or services.
  --no-pull     Update/build the current commit without contacting the remote.
  -h, --help    Show this help.

The checkout must be clean. DATABASE_URL in <prefix>/etc/hub.env must select
postgres://, postgresql://, or persistent pglite:. PostgreSQL backups require
pg_dump and pg_restore. The updater restarts only the MoreHelm server user
service (launchd: dev.morehelm.server; systemd: morehelm-server.service).
USAGE
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ] || [ "${2#-}" != "$2" ]; then
    die "option $1 needs a non-empty value"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      need_value "$1" "${2:-}"
      PREFIX_RAW="$2"
      shift 2
      ;;
    --prefix=*) PREFIX_RAW="${1#--prefix=}"; [ -n "$PREFIX_RAW" ] || die "--prefix needs a non-empty value"; shift ;;
    --source)
      need_value "$1" "${2:-}"
      SOURCE_RAW="$2"
      shift 2
      ;;
    --source=*) SOURCE_RAW="${1#--source=}"; [ -n "$SOURCE_RAW" ] || die "--source needs a non-empty value"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-pull) NO_PULL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

case "$HEALTH_TIMEOUT" in
  ''|*[!0-9]*) die "MOREHELM_HEALTH_TIMEOUT must be a positive whole number" ;;
esac
if [ "$HEALTH_TIMEOUT" -lt 1 ] || [ "$HEALTH_TIMEOUT" -gt 600 ]; then
  die "MOREHELM_HEALTH_TIMEOUT must be between 1 and 600 seconds"
fi

# Print a command without interpreting any argument as shell code.
print_command() {
  local rendered="" arg quoted
  for arg in "$@"; do
    printf -v quoted '%q' "$arg"
    rendered="$rendered $quoted"
  done
  printf '%s' "${rendered# }"
}

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "$(print_command "$@")"
    return 0
  fi
  "$@"
}

run_in() {
  local directory="$1"
  shift
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "(cd $(print_command "$directory") && $(print_command "$@"))"
    return 0
  fi
  (CDPATH= cd -- "$directory" && "$@")
}

existing_dir() {
  local raw="$1" expanded
  case "$raw" in
    "~") expanded="$HOME" ;;
    "~/"*) expanded="$HOME/${raw#\~/}" ;;
    *) expanded="$raw" ;;
  esac
  case "$expanded" in
    /*) ;;
    *) expanded="$PWD/$expanded" ;;
  esac
  [ -d "$expanded" ] || die "directory does not exist: $expanded"
  (CDPATH= cd -- "$expanded" && pwd -P)
}

assert_not_dangerous_root() {
  local path="$1" label="$2"
  case "$path" in
    "/"|"$HOME") die "$label must be a dedicated directory, not '$path'" ;;
  esac
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

# Decode the limited shell assignment syntax emitted by the installer. This is
# deliberately a parser, not eval/source: $(), backticks, redirects, and other
# shell syntax in a value remain literal characters and are never executed.
decode_env_value() {
  local raw="$1" quote="" ch next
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

read_hub_env() {
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      value="${BASH_REMATCH[3]}"
      case "$key" in
        PORT|DATABASE_URL)
          decode_env_value "$value" || die "invalid quoting for $key in $HUB_ENV"
          if [ "$key" = "PORT" ]; then ENV_PORT="$DECODED_ENV"; else ENV_DATABASE_URL="$DECODED_ENV"; fi
          ;;
      esac
    fi
  done < "$HUB_ENV"
  ENV_PORT="${ENV_PORT:-8787}"
  case "$ENV_PORT" in
    ''|*[!0-9]*) die "PORT in hub.env must be a whole number" ;;
  esac
  if [ "$ENV_PORT" -lt 1 ] || [ "$ENV_PORT" -gt 65535 ]; then
    die "PORT in hub.env must be between 1 and 65535"
  fi
  DATABASE_URL="$ENV_DATABASE_URL"
  [ -n "$DATABASE_URL" ] || die "DATABASE_URL is missing or empty in hub.env; an in-memory database cannot be backed up"
}

configure_node() {
  local node_dir
  if [ -x "$PREFIX/node/bin/node" ]; then
    NODE_BIN="$PREFIX/node/bin/node"
  else
    NODE_BIN="$(command -v node 2>/dev/null || true)"
  fi
  [ -n "$NODE_BIN" ] || die "Node.js was not found; run the MoreHelm installer first"
  node_dir="$(dirname "$NODE_BIN")"
  if [ -x "$node_dir/npm" ]; then
    NPM_BIN="$node_dir/npm"
  else
    NPM_BIN="$(command -v npm 2>/dev/null || true)"
  fi
  [ -n "$NPM_BIN" ] || die "npm was not found next to Node.js or on PATH"
  PATH="$node_dir:$PATH"
  export PATH
}

configure_database() {
  case "$DATABASE_URL" in
    [Pp][Gg][Ll][Ii][Tt][Ee]:*) DB_KIND="pglite" ;;
    [Pp][Oo][Ss][Tt][Gg][Rr][Ee][Ss]://*|[Pp][Oo][Ss][Tt][Gg][Rr][Ee][Ss][Qq][Ll]://*) DB_KIND="postgres" ;;
    *) die "DATABASE_URL must select PostgreSQL or persistent PGlite; in-memory/unknown databases are not supported" ;;
  esac

  if [ "$DB_KIND" = "postgres" ]; then
    if [ "$DRY_RUN" -eq 0 ]; then
      require_command pg_dump
      require_command pg_restore
      PG_DUMP_BIN="$(command -v pg_dump)"
      PG_RESTORE_BIN="$(command -v pg_restore)"
    fi
    return 0
  fi

  # Match apps/server/src/db.ts: strip only the pglite: scheme and an optional
  # empty // authority, decode percent escapes leniently, then resolve relative
  # paths against the app working directory. Do not echo the configured value.
  PGLITE_DIR="$("$NODE_BIN" -e '
    const path = require("node:path");
    const input = process.argv[1].trim();
    let rest = input.slice(input.indexOf(":") + 1);
    if (rest.startsWith("//")) rest = rest.slice(2);
    let decoded;
    try { decoded = decodeURIComponent(rest); } catch { decoded = rest; }
    if (!decoded || decoded === "/" || /[\0\r\n]/.test(decoded)) process.exit(2);
    process.stdout.write(path.resolve(process.argv[2], decoded));
  ' "$DATABASE_URL" "$APP_DIR" 2>/dev/null)" || die "PGlite DATABASE_URL has no safe data directory"
  [ -d "$PGLITE_DIR" ] || die "PGlite data directory does not exist: $PGLITE_DIR"
  PGLITE_DIR="$(existing_dir "$PGLITE_DIR")"
  assert_not_dangerous_root "$PGLITE_DIR" "PGlite data directory"
  case "$PGLITE_DIR" in
    "$PREFIX"|"$SOURCE_DIR"|"$APP_DIR"|"$BACKUP_ROOT")
      die "PGlite data directory overlaps an installation or source path: $PGLITE_DIR"
      ;;
  esac
  case "$PGLITE_DIR/" in
    "$SOURCE_DIR/"*|"$BACKUP_ROOT/"*) die "PGlite data must be outside the source checkout and backup directory" ;;
  esac
  case "$PREFIX/" in
    "$PGLITE_DIR/"*) die "PGlite data directory must not contain the installation prefix" ;;
  esac
  case "$SOURCE_DIR/" in
    "$PGLITE_DIR/"*) die "PGlite data directory must not contain the source checkout" ;;
  esac
}

service_name() {
  if [ "$OS" = "macos" ]; then printf '%s' "gui/$(id -u)/$HUB_LABEL"; else printf '%s' "$HUB_UNIT"; fi
}

stop_service() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "stop only the MoreHelm server service ($(service_name))"
    return 0
  fi
  if [ "$OS" = "macos" ]; then
    launchctl print "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1 || { warn "launchd service $HUB_LABEL is not loaded"; return 1; }
    launchctl bootout "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1 || { warn "could not stop launchd service $HUB_LABEL"; return 1; }
    # bootout returns before the server has exited, and launchd refuses to load it again until it has.
    local waited=0
    while launchctl print "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1; do
      if [ "$waited" -ge 60 ]; then warn "launchd service $HUB_LABEL did not finish stopping"; return 1; fi
      sleep 1
      waited=$((waited + 1))
    done
  else
    systemctl --user stop "$HUB_UNIT" || { warn "could not stop systemd user unit $HUB_UNIT"; return 1; }
  fi
  SERVER_STOPPED=1
  log "stopped only the MoreHelm server service"
}

start_service() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "start only the MoreHelm server service ($(service_name))"
    return 0
  fi
  if [ "$OS" = "macos" ]; then
    if launchctl print "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1; then
      launchctl kickstart -k "gui/$(id -u)/$HUB_LABEL" || return 1
    else
      launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$HUB_LABEL.plist" || return 1
    fi
    launchctl enable "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1 || true
  else
    systemctl --user start "$HUB_UNIT" || return 1
  fi
  SERVER_STOPPED=0
  log "started the MoreHelm server service"
}

restart_service() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "restart only the MoreHelm server service ($(service_name))"
    return 0
  fi
  if [ "$OS" = "macos" ]; then
    if launchctl print "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1; then
      launchctl kickstart -k "gui/$(id -u)/$HUB_LABEL" || return 1
    else
      launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$HUB_LABEL.plist" || return 1
    fi
    launchctl enable "gui/$(id -u)/$HUB_LABEL" >/dev/null 2>&1 || true
  else
    systemctl --user restart "$HUB_UNIT" || return 1
  fi
  SERVER_STOPPED=0
  log "restarted only the MoreHelm server service"
}

wait_for_health() {
  local attempt=1
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "poll $HEALTH_URL for up to $HEALTH_TIMEOUT seconds"
    return 0
  fi
  while [ "$attempt" -le "$HEALTH_TIMEOUT" ]; do
    if "$CURL_BIN" -fsS --max-time 2 -o /dev/null "$HEALTH_URL" >/dev/null 2>&1; then
      log "health check passed: $HEALTH_URL"
      return 0
    fi
    if [ "$attempt" -lt "$HEALTH_TIMEOUT" ]; then sleep 1; fi
    attempt=$((attempt + 1))
  done
  return 1
}

acquire_lock() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    die "another update may be running ($LOCK_DIR exists); inspect it before removing a stale empty lock with rmdir"
  fi
  LOCK_HELD=1
}

release_lock() {
  if [ "$LOCK_HELD" -eq 1 ] && [ "$LOCK_DIR" = "$PREFIX/.update-lock" ]; then
    rmdir "$LOCK_DIR" 2>/dev/null || warn "could not remove update lock $LOCK_DIR; inspect it manually"
    LOCK_HELD=0
  fi
}

create_backup() {
  local timestamp
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  if [ "$DRY_RUN" -eq 1 ]; then
    BACKUP_DIR="$BACKUP_ROOT/$timestamp-dry-run"
    plan "create private backup directory $BACKUP_ROOT/$timestamp-<unique>"
    plan "record old commit $OLD_COMMIT without recording environment values"
    return 0
  fi
  mkdir -p "$BACKUP_ROOT"
  BACKUP_ROOT="$(existing_dir "$BACKUP_ROOT")"
  [ "$(dirname "$BACKUP_ROOT")" = "$PREFIX" ] || die "backup directory must be a direct child of the verified prefix"
  chmod 700 "$BACKUP_ROOT"
  BACKUP_DIR="$(mktemp -d "$BACKUP_ROOT/$timestamp-XXXXXX")" || die "could not create a unique backup directory"
  chmod 700 "$BACKUP_DIR"
  printf 'old_commit=%s\ncreated_utc=%s\ndatabase=%s\n' "$OLD_COMMIT" "$timestamp" "$DB_KIND" > "$BACKUP_DIR/update.meta"
  chmod 600 "$BACKUP_DIR/update.meta"
  log "backup directory: $BACKUP_DIR"
}

backup_env() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "copy hub.env into the private backup (contents are never printed)"
    return 0
  fi
  cp -p "$HUB_ENV" "$BACKUP_DIR/hub.env"
  chmod 600 "$BACKUP_DIR/hub.env"
}

pg_dump_to() {
  local destination="$1" label="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "pg_dump $label to $destination (connection string redacted)"
    return 0
  fi
  # Keep native tool diagnostics in a private file: connection errors can reveal
  # configuration details. The connection string itself is never logged.
  if ! "$PG_DUMP_BIN" --dbname="$DATABASE_URL" --format=custom --file="$destination" >>"$BACKUP_DIR/postgres.log" 2>&1; then
    chmod 600 "$BACKUP_DIR/postgres.log" 2>/dev/null || true
    warn "pg_dump failed for $label; see the private log in $BACKUP_DIR"
    return 1
  fi
  [ -s "$destination" ] || { warn "pg_dump produced an empty $label backup"; return 1; }
  chmod 600 "$destination" "$BACKUP_DIR/postgres.log" 2>/dev/null || true
}

backup_database() {
  step "Backing up the database"
  if [ "$DB_KIND" = "postgres" ]; then
    pg_dump_to "$BACKUP_DIR/postgres.dump" "the current database"
    [ "$DRY_RUN" -eq 1 ] || [ -s "$BACKUP_DIR/postgres.dump" ] || die "PostgreSQL backup is empty"
    log "PostgreSQL backup complete (connection details redacted)"
    return 0
  fi
  stop_service
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "cp -a <verified PGlite data directory> $BACKUP_DIR/pglite"
  else
    cp -a "$PGLITE_DIR" "$BACKUP_DIR/pglite"
    chmod -R go-rwx "$BACKUP_DIR/pglite"
  fi
  # Keep the old build available while npm and the web build run. The service
  # is restarted again to load the new build after those steps complete.
  start_service || die "database was backed up, but the old server could not be restarted"
  log "PGlite backup complete"
}

build_app() {
  step "Installing dependencies, typechecking, and building the web UI"
  run_in "$APP_DIR" "$NPM_BIN" ci --include=dev || return 1
  run_in "$APP_DIR" "$NPM_BIN" run typecheck || return 1
  run_in "$APP_DIR" "$NPM_BIN" run build -w apps/web || return 1
  if [ "$DRY_RUN" -eq 0 ]; then
    [ -f "$APP_DIR/apps/web/dist/index.html" ] || { warn "web build did not produce apps/web/dist/index.html"; return 1; }
  fi
}

checkout_old_commit() {
  if [ -n "$OLD_BRANCH" ]; then
    run_in "$SOURCE_DIR" git checkout --force -B "$OLD_BRANCH" "$OLD_COMMIT"
  else
    run_in "$SOURCE_DIR" git checkout --force "$OLD_COMMIT"
  fi
}

restore_env() {
  if [ -f "$HUB_ENV" ]; then
    cp -p "$HUB_ENV" "$BACKUP_DIR/failed-hub.env" || return 1
    chmod 600 "$BACKUP_DIR/failed-hub.env" 2>/dev/null || true
  fi
  cp -p "$BACKUP_DIR/hub.env" "$HUB_ENV" || return 1
  chmod 600 "$HUB_ENV" 2>/dev/null || true
}

restore_pglite() {
  # Move rather than delete. Both paths were derived from verified existing
  # directories, and the destination is inside this run's private backup.
  [ "$BACKUP_DIR" != "$BACKUP_ROOT" ] || return 1
  case "$BACKUP_DIR" in "$BACKUP_ROOT"/*-*) ;; *) return 1 ;; esac
  if [ -d "$PGLITE_DIR" ]; then
    [ ! -e "$BACKUP_DIR/failed-pglite" ] || { warn "failed-pglite already exists in the backup"; return 1; }
    mv "$PGLITE_DIR" "$BACKUP_DIR/failed-pglite" || return 1
  fi
  [ ! -e "$PGLITE_DIR" ] || return 1
  cp -a "$BACKUP_DIR/pglite" "$PGLITE_DIR" || return 1
  chmod -R go-rwx "$PGLITE_DIR" 2>/dev/null || true
  log "old PGlite data restored; failed new data is preserved separately"
}

restore_postgres() {
  # Never overwrite the failed database before making a separate dump. If that
  # dump fails, leave the database untouched so no copy of either state is lost.
  pg_dump_to "$BACKUP_DIR/failed-postgres.dump" "the failed new database" || {
    warn "could not preserve the failed PostgreSQL data; refusing to overwrite it"
    return 1
  }
  if ! "$PG_RESTORE_BIN" --clean --if-exists --exit-on-error --dbname="$DATABASE_URL" "$BACKUP_DIR/postgres.dump" >>"$BACKUP_DIR/postgres.log" 2>&1; then
    chmod 600 "$BACKUP_DIR/postgres.log" 2>/dev/null || true
    warn "pg_restore failed; see the private log in $BACKUP_DIR"
    return 1
  fi
  chmod 600 "$BACKUP_DIR/postgres.log" 2>/dev/null || true
  log "old PostgreSQL data restored; failed new data was dumped separately"
}

rollback() {
  local failed=0 stopped=0
  ROLLBACK_RUNNING=1
  step "Update failed; rolling back to $OLD_COMMIT"
  warn "backup and failed-state artifacts will remain in $BACKUP_DIR"

  if stop_service; then stopped=1; else failed=1; fi

  if ! checkout_old_commit; then
    warn "could not check out the old commit"
    failed=1
  fi
  if ! restore_env; then
    warn "could not restore hub.env"
    failed=1
  fi

  if [ "$stopped" -eq 1 ]; then
    if [ "$DB_KIND" = "pglite" ]; then
      if ! restore_pglite; then warn "PGlite restore failed"; failed=1; fi
    else
      if ! restore_postgres; then warn "PostgreSQL restore failed"; failed=1; fi
    fi
  else
    warn "database restore skipped because the server could not be stopped"
  fi

  if ! build_app; then warn "rollback build failed"; failed=1; fi
  if ! restart_service; then warn "rollback service restart failed"; failed=1; fi
  if ! wait_for_health; then
    warn "rollback health check failed at $HEALTH_URL"
    failed=1
  fi

  if [ "$failed" -eq 0 ]; then
    if [ "$DRY_RUN" -eq 0 ]; then printf 'rollback_complete=1\n' >> "$BACKUP_DIR/update.meta"; fi
    log "rollback completed and the old version is healthy"
    return 0
  fi
  return 1
}

restart_terminal_service() {
  if [ "$DRY_RUN" -eq 1 ]; then
    plan "restart only the Open Terminal service"
    return 0
  fi
  if [ "$OS" = "macos" ]; then
    launchctl print "gui/$(id -u)/$TERMINAL_LABEL" >/dev/null 2>&1 || return 1
    launchctl kickstart -k "gui/$(id -u)/$TERMINAL_LABEL" || return 1
  else
    systemctl --user restart "$TERMINAL_UNIT" || return 1
  fi
  log "restarted the Open Terminal service"
}

# Deliberate, pinned Open Terminal update — never a silent floating
# upgrade. The target is the pin in the UPDATED checkout's installer
# (OPEN_TERMINAL_VERSION in scripts/install/install.sh, the source of
# truth). Reports current vs target and skips cleanly when they match.
# Runs after the hub is healthy and never rolls the hub back: a failure
# is warned about loudly, with the manual remedy named.
update_open_terminal() {
  step "Updating Open Terminal to the pinned version"
  local pin uv_bin current
  pin="$(sed -n 's/^OPEN_TERMINAL_VERSION="\([0-9.]*\)".*/\1/p' "$APP_DIR/scripts/install/install.sh" | head -n 1 || true)"
  if [ -z "$pin" ]; then
    warn "could not read OPEN_TERMINAL_VERSION from $APP_DIR/scripts/install/install.sh; skipping the Open Terminal update"
    return 0
  fi
  # Resolve uv the way the installer's ensure_uv does: the prefix first,
  # then ~/.local/bin, then PATH. (The tool dir below stays the prefix's —
  # that is where the installer puts the tools regardless of which uv
  # binary manages them.)
  uv_bin=""
  if [ -x "$PREFIX/bin/uv" ]; then
    uv_bin="$PREFIX/bin/uv"
  elif [ -x "$HOME/.local/bin/uv" ]; then
    uv_bin="$HOME/.local/bin/uv"
  elif command -v uv >/dev/null 2>&1; then
    uv_bin="$(command -v uv)"
  fi
  if [ -z "$uv_bin" ]; then
    log "uv was not found; skipping the Open Terminal update"
    return 0
  fi
  current="$(UV_TOOL_DIR="$PREFIX/uv/tools" UV_TOOL_BIN_DIR="$PREFIX/bin" UV_CACHE_DIR="$PREFIX/cache/uv" "$uv_bin" tool list 2>/dev/null | awk '$1 == "open-terminal" { v = $2; sub(/^v/, "", v); print v; exit }')"
  if [ -z "$current" ]; then
    log "Open Terminal is not installed as a uv tool under $PREFIX; skipping"
    return 0
  fi
  log "Open Terminal: current v$current, pinned v$pin"
  if [ "$current" = "$pin" ]; then
    log "already at the pinned version; nothing to do"
    return 0
  fi
  if ! run env UV_TOOL_DIR="$PREFIX/uv/tools" UV_TOOL_BIN_DIR="$PREFIX/bin" UV_CACHE_DIR="$PREFIX/cache/uv" "$uv_bin" tool install --force "open-terminal==$pin"; then
    warn "Open Terminal update to v$pin FAILED — the hub update itself succeeded. Re-run the installer, or update manually: uv tool install 'open-terminal==$pin'"
    return 0
  fi
  restart_terminal_service || warn "Open Terminal was updated to v$pin but its service could not be restarted; restart it manually so the new version takes effect"
  log "Open Terminal updated to v$pin"
}

# Claude and Codex adapters follow the pins of the updated checkout, with the
# installer's own functions. Like Open Terminal, this never rolls the hub back.
update_agents() {
  local installer="$APP_DIR/scripts/install/install.sh" ot_env="$PREFIX/etc/open-terminal.env"
  [ -f "$ot_env" ] && grep -q '^ensure_agents()' "$installer" || return 0
  local before
  before="$(cat "$ot_env")"
  # In a subshell: sourcing the installer replaces this script's variables and helpers.
  (
    agents_prefix="$PREFIX" agents_env="$ot_env" agents_node="$NODE_BIN" agents_npm="$NPM_BIN" agents_dry="$DRY_RUN"
    . "$installer"
    PREFIX="$agents_prefix" OT_ENV_FILE="$agents_env" NODE_BIN="$agents_node" NPM_BIN="$agents_npm" DRY_RUN="$agents_dry"
    TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/morehelm-agents.XXXXXX")"
    trap 'rm -rf -- "$TMP_DIR"' EXIT
    ensure_node() { :; }
    sandbox="$(read_env_value "$OT_ENV_FILE" "MOREHELM_SANDBOX_MODE")"
    SANDBOX_EFFECTIVE_BACKEND="${sandbox:-none}"
    ensure_agents
    write_agent_env
  ) || warn "Claude and Codex could not be updated; re-run the installer"
  if [ "$(cat "$ot_env")" != "$before" ]; then
    restart_terminal_service || warn "restart Open Terminal so the change takes effect"
  fi
}

on_exit() {
  local status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$ROLLBACK_NEEDED" -eq 1 ] && [ "$ROLLBACK_RUNNING" -eq 0 ]; then
    ROLLBACK_NEEDED=0
    if rollback; then
      warn "update failed; rollback succeeded (original update error remains the exit reason)"
    else
      warn "update failed and rollback needs manual attention; do not delete the backup"
    fi
    status=1
  elif [ "$status" -ne 0 ] && [ "$SERVER_STOPPED" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
    # A backup/preflight error can happen before an update starts. Do not leave
    # a stopped old server behind in that case.
    warn "attempting to restart the unchanged server after the failed backup"
    start_service || warn "server restart failed; use the documented service command"
  fi
  release_lock
  exit "$status"
}
trap on_exit EXIT

step "Validating the existing MoreHelm installation"
require_command git
PREFIX="$(existing_dir "$PREFIX_RAW")"
assert_not_dangerous_root "$PREFIX" "installation prefix"
if [ -z "$SOURCE_RAW" ]; then SOURCE_RAW="$PREFIX/src"; fi
SOURCE_DIR="$(existing_dir "$SOURCE_RAW")"
assert_not_dangerous_root "$SOURCE_DIR" "source checkout"
[ "$PREFIX" != "$SOURCE_DIR" ] || die "installation prefix and source checkout must be different directories"
case "$PREFIX/" in
  "$SOURCE_DIR/"*) die "installation prefix must not be inside the source checkout" ;;
esac
if [ -f "$SOURCE_DIR/apps/server/package.json" ]; then
  APP_DIR="$SOURCE_DIR"
elif [ -f "$SOURCE_DIR/morehelm/apps/server/package.json" ]; then
  APP_DIR="$SOURCE_DIR/morehelm"
else
  die "server workspace not found under $SOURCE_DIR (expected apps/server/package.json or legacy morehelm/apps/server/package.json)"
fi
[ -f "$APP_DIR/package.json" ] || die "app not found at $APP_DIR"
[ -f "$APP_DIR/package-lock.json" ] || die "package-lock.json not found at $APP_DIR"
HUB_ENV="$PREFIX/etc/hub.env"
[ -f "$HUB_ENV" ] || die "hub environment file not found: $HUB_ENV"
BACKUP_ROOT="$PREFIX/backups"
[ ! -L "$BACKUP_ROOT" ] || die "backup directory must not be a symbolic link: $BACKUP_ROOT"
LOCK_DIR="$PREFIX/.update-lock"

SOURCE_TOP="$(git -C "$SOURCE_DIR" rev-parse --show-toplevel 2>/dev/null)" || die "--source is not a git checkout: $SOURCE_DIR"
SOURCE_TOP="$(existing_dir "$SOURCE_TOP")"
[ "$SOURCE_TOP" = "$SOURCE_DIR" ] || die "--source must be the git checkout root (found $SOURCE_TOP)"
[ -z "$(git -C "$SOURCE_DIR" --no-optional-locks status --porcelain --untracked-files=all)" ] || die "source checkout is not clean; commit/stash tracked and untracked changes before updating"
OLD_COMMIT="$(git -C "$SOURCE_DIR" rev-parse --verify HEAD)" || die "could not record the old commit"
OLD_BRANCH="$(git -C "$SOURCE_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
if [ "$NO_PULL" -eq 0 ] && [ -z "$OLD_BRANCH" ] && [ "$DRY_RUN" -eq 0 ]; then
  die "cannot pull from a detached HEAD; check out a branch or use --no-pull"
fi
log "old commit: $OLD_COMMIT"

configure_node
read_hub_env
configure_database
HEALTH_URL="http://127.0.0.1:$ENV_PORT/health"
case "$(uname -s)" in
  Darwin) OS="macos" ;;
  Linux) OS="linux" ;;
  *) die "unsupported operating system; use update.ps1 on Windows" ;;
esac
if [ "$DRY_RUN" -eq 0 ]; then
  require_command curl
  CURL_BIN="$(command -v curl)"
fi

step "Planning update"
log "prefix: $PREFIX"
log "source: $SOURCE_DIR"
log "app: $APP_DIR"
log "database backup mode: $DB_KIND"
if [ "$DRY_RUN" -eq 1 ]; then log "dry run: no files, checkout, or services will be changed"; fi

acquire_lock
create_backup
backup_env
backup_database
ROLLBACK_NEEDED=1

if [ "$NO_PULL" -eq 1 ]; then
  step "Skipping git pull (--no-pull)"
  NEW_COMMIT="$OLD_COMMIT"
elif [ "$DRY_RUN" -eq 1 ]; then
  step "Fast-forwarding the source"
  run_in "$SOURCE_DIR" git pull --ff-only
  NEW_COMMIT="<commit-after-fast-forward>"
else
  step "Fast-forwarding the source"
  run_in "$SOURCE_DIR" git pull --ff-only
  NEW_COMMIT="$(git -C "$SOURCE_DIR" rev-parse --verify HEAD)"
fi
log "update target: $NEW_COMMIT"

build_app
restart_service || die "could not restart the updated MoreHelm server"
if ! wait_for_health; then
  die "updated server failed its health check at $HEALTH_URL"
fi

ROLLBACK_NEEDED=0
update_open_terminal
update_agents

if [ "$DRY_RUN" -eq 0 ]; then
  printf 'new_commit=%s\nupdate_complete=1\n' "$NEW_COMMIT" >> "$BACKUP_DIR/update.meta"
fi
step "Update complete"
log "healthy at $HEALTH_URL"
log "backup retained at $BACKUP_DIR"
exit 0
