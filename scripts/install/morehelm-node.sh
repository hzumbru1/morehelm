#!/usr/bin/env bash
# MoreHelm node helper CLI (macOS and Linux, zero external dependencies).
#
# Installed to <prefix>/bin/morehelm-node by scripts/install/install.sh.
# Supports: status, doctor (redacted), logs [--lines N], restart.
set -euo pipefail

TERMINAL_LABEL="dev.morehelm.open-terminal"
HUB_LABEL="dev.morehelm.server"
TERMINAL_UNIT="morehelm-open-terminal.service"
HUB_UNIT="morehelm-server.service"

PREFIX_ARG=""
CMD=""
LINES="100"
FOLLOW=0
LOG_TARGET="all"
DRY_RUN=0

usage() {
  cat <<'USAGE'
MoreHelm node helper CLI

Usage:
  morehelm-node [--prefix DIR] <command> [options]

Commands:
  status                    Show node service, Open Terminal health, and tunnel status
  doctor                    Run redacted diagnostics (never prints keys or tokens)
  logs [--lines N] [-f] [--target open-terminal|tunnel|server|all]
                            Show recent node log lines (default: 100 lines)
  restart [--dry-run]       Restart the MoreHelm Open Terminal service
  help                      Show this help

Options:
  --prefix DIR              Override install prefix (default: auto-detected or ~/.morehelm)
  --lines N, -n N           Number of log lines to display (default: 100)
  --follow, -f              Follow log output (logs command)
  --target NAME             Log target: all, open-terminal, tunnel, server
  --dry-run                 Print restart command without executing it
  -h, --help                Show this help
USAGE
}

die() {
  printf 'morehelm-node: ERROR: %s\n' "$*" >&2
  exit 1
}

detect_os() {
  case "$(uname -s 2>/dev/null || echo unknown)" in
    Darwin) printf 'macos' ;;
    Linux) printf 'linux' ;;
    *) printf 'other' ;;
  esac
}

resolve_prefix() {
  if [ -n "$PREFIX_ARG" ]; then
    printf '%s' "$PREFIX_ARG"
    return 0
  fi
  if [ -n "${MOREHELM_PREFIX:-}" ]; then
    printf '%s' "$MOREHELM_PREFIX"
    return 0
  fi
  # If running from <prefix>/bin/morehelm-node, prefer that <prefix>.
  local script_path="${BASH_SOURCE[0]:-$0}"
  if [ -f "$script_path" ]; then
    local script_dir parent_dir
    script_dir="$(cd "$(dirname "$script_path")" 2>/dev/null && pwd -P || true)"
    if [ -n "$script_dir" ] && [ "$(basename "$script_dir")" = "bin" ]; then
      parent_dir="$(dirname "$script_dir")"
      if [ -d "$parent_dir/etc" ] || [ -d "$parent_dir/logs" ]; then
        printf '%s' "$parent_dir"
        return 0
      fi
    fi
  fi
  printf '%s' "${HOME:-/tmp}/.morehelm"
}

# Safe non-executing parser for installer-written env files (never source/eval).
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

# Strip any accidental credentials or query string from a URL before display.
sanitize_url() {
  local u="$1"
  u="${u%%\?*}"
  u="${u%%\#*}"
  printf '%s' "$u" | sed -E 's#(https?://)[^/@]+@#\1***@#'
}

file_mode_octal() {
  local path="$1"
  if stat -f '%Lp' "$path" >/dev/null 2>&1; then
    stat -f '%Lp' "$path"
  elif stat -c '%a' "$path" >/dev/null 2>&1; then
    stat -c '%a' "$path"
  else
    printf 'unknown'
  fi
}

file_size_bytes() {
  local path="$1"
  if [ ! -f "$path" ] || [ -L "$path" ]; then
    printf '0'
    return 0
  fi
  if stat -f '%z' "$path" >/dev/null 2>&1; then
    stat -f '%z' "$path"
  elif stat -c '%s' "$path" >/dev/null 2>&1; then
    stat -c '%s' "$path"
  else
    wc -c < "$path" | tr -d '[:space:]'
  fi
}

format_bytes() {
  local b="$1"
  if [ "$b" -ge 1048576 ]; then
    awk -v n="$b" 'BEGIN { printf "%.2f MiB", n / 1048576 }'
  elif [ "$b" -ge 1024 ]; then
    awk -v n="$b" 'BEGIN { printf "%.1f KiB", n / 1024 }'
  else
    printf '%s B' "$b"
  fi
}

probe_host_for_bind() {
  local bind="$1"
  case "$bind" in
    ""|"0.0.0.0"|"*") printf '127.0.0.1' ;;
    "::") printf '[::1]' ;;
    *:*)
      case "$bind" in
        \[*\]) printf '%s' "$bind" ;;
        *) printf '[%s]' "$bind" ;;
      esac
      ;;
    *) printf '%s' "$bind" ;;
  esac
}

probe_open_terminal_health() {
  local host="$1" port="$2"
  local probe_host url http_code=""
  probe_host="$(probe_host_for_bind "$host")"
  url="http://${probe_host}:${port}/health"
  if command -v curl >/dev/null 2>&1; then
    http_code="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    http_code="${http_code:-000}"
    if [ "$http_code" = "200" ]; then
      printf 'healthy (HTTP 200 at %s)' "$url"
      return 0
    fi
    printf 'unreachable (HTTP %s at %s)' "$http_code" "$url"
    return 1
  fi
  printf 'unknown (curl not installed; target %s)' "$url"
  return 1
}

get_service_state() {
  local os="$1" kind="$2"
  if [ "$os" = "macos" ]; then
    local label="$TERMINAL_LABEL"
    if [ "$kind" = "hub" ]; then label="$HUB_LABEL"; fi
    local uid
    uid="$(id -u)"
    if ! command -v launchctl >/dev/null 2>&1; then
      printf 'unknown (launchctl unavailable)'
      return 1
    fi
    local out=""
    if out="$(launchctl print "gui/${uid}/${label}" 2>/dev/null)"; then
      local state pid
      state="$(printf '%s\n' "$out" | awk '/state = /{print $NF; exit}')"
      pid="$(printf '%s\n' "$out" | awk '/pid = /{print $NF; exit}')"
      if [ -n "$pid" ]; then
        printf 'running (launchd %s, state=%s, pid=%s)' "$label" "${state:-unknown}" "$pid"
        return 0
      fi
      printf 'loaded (launchd %s, state=%s)' "$label" "${state:-unknown}"
      return 1
    fi
    printf 'not loaded (launchd %s)' "$label"
    return 1
  elif [ "$os" = "linux" ]; then
    local unit="$TERMINAL_UNIT"
    if [ "$kind" = "hub" ]; then unit="$HUB_UNIT"; fi
    if ! command -v systemctl >/dev/null 2>&1; then
      printf 'unknown (systemctl unavailable)'
      return 1
    fi
    local active=""
    active="$(systemctl --user is-active "$unit" 2>/dev/null || true)"
    if [ "$active" = "active" ]; then
      local pid=""
      pid="$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || true)"
      printf 'running (systemd %s, pid=%s)' "$unit" "${pid:-unknown}"
      return 0
    fi
    printf '%s (systemd %s)' "${active:-inactive}" "$unit"
    return 1
  else
    printf 'unsupported OS'
    return 1
  fi
}

cmd_status() {
  local prefix="$1" os="$2"
  local etc_dir="$prefix/etc"
  local log_dir="$prefix/logs"
  local ot_env="$etc_dir/open-terminal.env"
  local tunnel_env="$etc_dir/tunnel.env"
  local install_env="$etc_dir/install.env"

  local mode="node"
  if [ -f "$install_env" ]; then
    local m
    m="$(read_env_value "$install_env" "MOREHELM_INSTALL_MODE")"
    if [ -n "$m" ]; then mode="$m"; fi
  elif [ -f "$etc_dir/hub.env" ]; then
    mode="hub"
  fi

  local ot_host ot_port sb_mode
  ot_host="$(read_env_value "$ot_env" "OPEN_TERMINAL_HOST")"
  ot_port="$(read_env_value "$ot_env" "OPEN_TERMINAL_PORT")"
  sb_mode="$(read_env_value "$ot_env" "MOREHELM_SANDBOX_MODE")"
  ot_host="${ot_host:-127.0.0.1}"
  ot_port="${ot_port:-18080}"
  sb_mode="${sb_mode:-none}"

  local transport="direct"
  if [ -f "$tunnel_env" ] || [ -f "$prefix/tunnel.key" ]; then
    transport="tunnel"
  fi

  local svc_state="" health_state=""
  svc_state="$(get_service_state "$os" "terminal" || true)"
  health_state="$(probe_open_terminal_health "$ot_host" "$ot_port" || true)"

  printf 'MoreHelm Node Status\n'
  printf '  prefix:         %s\n' "$prefix"
  printf '  os:             %s\n' "$os"
  printf '  mode:           %s\n' "$mode"
  printf '  transport:      %s\n' "$transport"
  printf '  sandbox:        %s\n' "$sb_mode"
  printf '  service:        %s\n' "$svc_state"
  printf '  open-terminal:  %s (bind %s:%s)\n' "$health_state" "$ot_host" "$ot_port"

  if [ "$transport" = "tunnel" ]; then
    local hub_url device_id key_status="missing" revoked_status="no"
    hub_url="$(read_env_value "$tunnel_env" "MOREHELM_HUB_URL")"
    device_id="$(read_env_value "$tunnel_env" "MOREHELM_DEVICE_ID")"
    if [ -f "$prefix/tunnel.key" ] && [ -s "$prefix/tunnel.key" ]; then
      key_status="present (redacted)"
    fi
    if [ -f "$prefix/tunnel.revoked" ]; then
      revoked_status="YES (tunnel.revoked present — re-pair or rotate key)"
    fi
    printf '  tunnel hub:     %s\n' "$(sanitize_url "${hub_url:-not configured}")"
    printf '  tunnel device:  %s\n' "${device_id:-not configured}"
    printf '  tunnel key:     %s\n' "$key_status"
    printf '  tunnel revoked: %s\n' "$revoked_status"
  fi

  if [ "$mode" = "hub" ]; then
    local hub_state=""
    hub_state="$(get_service_state "$os" "hub" || true)"
    printf '  hub service:    %s\n' "$hub_state"
  fi

  local ot_log="$log_dir/open-terminal.log"
  local tunnel_log="$log_dir/tunnel.log"
  if [ -f "$ot_log" ]; then
    printf '  terminal log:   %s (%s)\n' "$ot_log" "$(format_bytes "$(file_size_bytes "$ot_log")")"
  else
    printf '  terminal log:   %s (not created yet)\n' "$ot_log"
  fi
  if [ -f "$tunnel_log" ]; then
    printf '  tunnel log:     %s (%s)\n' "$tunnel_log" "$(format_bytes "$(file_size_bytes "$tunnel_log")")"
  fi
}

cmd_doctor() {
  local prefix="$1" os="$2"
  local etc_dir="$prefix/etc"
  local bin_dir="$prefix/bin"
  local log_dir="$prefix/logs"
  local ot_env="$etc_dir/open-terminal.env"
  local tunnel_env="$etc_dir/tunnel.env"

  local ok_count=0 warn_count=0 fail_count=0

  doc_ok() { ok_count=$((ok_count + 1)); printf '[OK]   %s\n' "$*"; }
  doc_warn() { warn_count=$((warn_count + 1)); printf '[WARN] %s\n' "$*"; }
  doc_fail() { fail_count=$((fail_count + 1)); printf '[FAIL] %s\n' "$*"; }

  printf 'MoreHelm Node Doctor (secrets redacted)\n'
  printf '  prefix: %s\n\n' "$prefix"

  if [ -d "$prefix" ]; then
    doc_ok "prefix directory exists: $prefix"
  else
    doc_fail "prefix directory missing: $prefix"
  fi

  # Open Terminal env & API key (strictly redacted)
  if [ -f "$ot_env" ]; then
    local mode_oct
    mode_oct="$(file_mode_octal "$ot_env")"
    if [ "$mode_oct" = "600" ] || [ "$mode_oct" = "400" ]; then
      doc_ok "open-terminal.env exists (mode $mode_oct)"
    else
      doc_warn "open-terminal.env has mode $mode_oct (recommended: 600)"
    fi
    local api_key
    api_key="$(read_env_value "$ot_env" "OPEN_TERMINAL_API_KEY")"
    if [ -n "$api_key" ]; then
      doc_ok "OPEN_TERMINAL_API_KEY is configured (redacted)"
    else
      doc_fail "OPEN_TERMINAL_API_KEY is empty or missing in open-terminal.env"
    fi
  else
    doc_fail "missing $ot_env"
  fi

  # Binaries & launcher
  if [ -x "$bin_dir/open-terminal" ]; then
    doc_ok "open-terminal binary is executable: $bin_dir/open-terminal"
  else
    doc_fail "open-terminal binary missing or not executable: $bin_dir/open-terminal"
  fi

  if [ -x "$bin_dir/morehelm-terminal" ]; then
    doc_ok "launcher is executable: $bin_dir/morehelm-terminal"
  else
    doc_fail "launcher missing or not executable: $bin_dir/morehelm-terminal"
  fi

  # Service definition & runtime state
  if [ "$os" = "macos" ]; then
    local plist="$HOME/Library/LaunchAgents/${TERMINAL_LABEL}.plist"
    if [ -f "$plist" ]; then
      doc_ok "launchd plist present: $plist"
    else
      doc_warn "launchd plist not found: $plist"
    fi
  elif [ "$os" = "linux" ]; then
    local unit_path="$HOME/.config/systemd/user/${TERMINAL_UNIT}"
    if [ -f "$unit_path" ]; then
      doc_ok "systemd user unit present: $unit_path"
    else
      doc_warn "systemd user unit not found: $unit_path"
    fi
  fi

  local svc_state=""
  if svc_state="$(get_service_state "$os" "terminal")"; then
    doc_ok "service active: $svc_state"
  else
    doc_warn "service not active: $svc_state"
  fi

  # Local Open Terminal health check
  local ot_host ot_port
  ot_host="$(read_env_value "$ot_env" "OPEN_TERMINAL_HOST")"
  ot_port="$(read_env_value "$ot_env" "OPEN_TERMINAL_PORT")"
  ot_host="${ot_host:-127.0.0.1}"
  ot_port="${ot_port:-18080}"
  local health_msg=""
  if health_msg="$(probe_open_terminal_health "$ot_host" "$ot_port")"; then
    doc_ok "Open Terminal health: $health_msg"
  else
    doc_warn "Open Terminal health: $health_msg"
  fi

  # Outbound tunnel checks (when configured)
  if [ -f "$tunnel_env" ] || [ -f "$prefix/tunnel.key" ]; then
    if [ -f "$prefix/tunnel.revoked" ]; then
      doc_fail "tunnel.revoked marker present — tunnel is permanently stopped until re-paired or key rotated"
    else
      doc_ok "tunnel.revoked marker absent"
    fi
    if [ -f "$prefix/tunnel.key" ] && [ -s "$prefix/tunnel.key" ]; then
      local tk_mode
      tk_mode="$(file_mode_octal "$prefix/tunnel.key")"
      if [ "$tk_mode" = "600" ] || [ "$tk_mode" = "400" ]; then
        doc_ok "tunnel.key present (mode $tk_mode, redacted)"
      else
        doc_warn "tunnel.key present (redacted) with mode $tk_mode (recommended: 600)"
      fi
    else
      doc_fail "tunnel.key missing or empty"
    fi
    if [ -f "$tunnel_env" ]; then
      local hub_url dev_id cf_id cf_secret
      hub_url="$(read_env_value "$tunnel_env" "MOREHELM_HUB_URL")"
      dev_id="$(read_env_value "$tunnel_env" "MOREHELM_DEVICE_ID")"
      cf_id="$(read_env_value "$tunnel_env" "CF_ACCESS_CLIENT_ID")"
      cf_secret="$(read_env_value "$tunnel_env" "CF_ACCESS_CLIENT_SECRET")"
      if [ -n "$hub_url" ] && [ -n "$dev_id" ]; then
        doc_ok "tunnel.env configured: hub=$(sanitize_url "$hub_url"), deviceId=$dev_id"
      else
        doc_fail "tunnel.env missing MOREHELM_HUB_URL or MOREHELM_DEVICE_ID"
      fi
      if [ -n "$cf_id" ] || [ -n "$cf_secret" ]; then
        if [ -n "$cf_id" ] && [ -n "$cf_secret" ]; then
          doc_ok "Cloudflare Access service token configured (redacted)"
        else
          doc_warn "Cloudflare Access service token partially configured (redacted)"
        fi
      fi
    else
      doc_fail "tunnel.env missing at $tunnel_env"
    fi
    if [ -f "$bin_dir/node-tunnel.mjs" ]; then
      doc_ok "outbound tunnel client present: $bin_dir/node-tunnel.mjs"
    else
      doc_fail "outbound tunnel client missing: $bin_dir/node-tunnel.mjs"
    fi
    if [ -x "$prefix/node/bin/node" ] || command -v node >/dev/null 2>&1; then
      doc_ok "node runtime available for outbound tunnel"
    else
      doc_fail "node runtime not found for outbound tunnel"
    fi
  fi

  # Hub env secret hygiene check (never print values)
  if [ -f "$etc_dir/hub.env" ]; then
    local hub_mode
    hub_mode="$(file_mode_octal "$etc_dir/hub.env")"
    if [ "$hub_mode" = "600" ] || [ "$hub_mode" = "400" ]; then
      doc_ok "hub.env exists (mode $hub_mode, values redacted)"
    else
      doc_warn "hub.env has mode $hub_mode (recommended: 600, values redacted)"
    fi
  fi

  # Logs & disk space
  if [ -d "$log_dir" ]; then
    local log_name f backups sz
    for log_name in open-terminal.log tunnel.log server.log; do
      f="$log_dir/$log_name"
      if [ -f "$f" ]; then
        sz="$(file_size_bytes "$f")"
        backups=0
        for idx in 1 2 3; do
          if [ -f "${f}.${idx}" ]; then backups=$((backups + 1)); fi
        done
        doc_ok "log $log_name: $(format_bytes "$sz") (rotated backups: $backups)"
      fi
    done
    if command -v df >/dev/null 2>&1; then
      local df_line
      df_line="$(df -h "$log_dir" 2>/dev/null | awk 'NR==2 {print $4 " free (" $5 " used)"}')"
      if [ -n "$df_line" ]; then
        doc_ok "disk space at $log_dir: $df_line"
      fi
    fi
  else
    doc_warn "log directory missing: $log_dir"
  fi

  printf '\ndoctor summary: %d ok, %d warn, %d fail\n' "$ok_count" "$warn_count" "$fail_count"
  if [ "$fail_count" -gt 0 ]; then
    return 1
  fi
  return 0
}

cmd_logs() {
  local prefix="$1"
  local log_dir="$prefix/logs"
  local files=()

  case "$LOG_TARGET" in
    open-terminal|terminal)
      files+=("$log_dir/open-terminal.log")
      ;;
    tunnel)
      files+=("$log_dir/tunnel.log")
      ;;
    server)
      files+=("$log_dir/server.log")
      ;;
    all)
      [ -f "$log_dir/open-terminal.log" ] && files+=("$log_dir/open-terminal.log")
      [ -f "$log_dir/tunnel.log" ] && files+=("$log_dir/tunnel.log")
      [ -f "$log_dir/server.log" ] && files+=("$log_dir/server.log")
      ;;
    *)
      die "unknown --target '$LOG_TARGET' (expected: all, open-terminal, tunnel, server)"
      ;;
  esac

  if [ "${#files[@]}" -eq 0 ]; then
    printf 'No log files found under %s\n' "$log_dir"
    return 0
  fi

  local existing=()
  local f
  for f in "${files[@]}"; do
    if [ -f "$f" ]; then
      existing+=("$f")
    else
      printf 'Log file does not exist yet: %s\n' "$f" >&2
    fi
  done
  if [ "${#existing[@]}" -eq 0 ]; then
    return 0
  fi

  if [ "$FOLLOW" -eq 1 ]; then
    exec tail -n "$LINES" -f "${existing[@]}"
  else
    tail -n "$LINES" "${existing[@]}"
  fi
}

cmd_restart() {
  local os="$1"
  if [ "$os" = "macos" ]; then
    local uid
    uid="$(id -u)"
    local target="gui/${uid}/${TERMINAL_LABEL}"
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '[dry-run] launchctl kickstart -k %s\n' "$target"
      return 0
    fi
    if launchctl kickstart -k "$target"; then
      printf 'Restarted %s\n' "$TERMINAL_LABEL"
      return 0
    fi
    die "failed to restart $TERMINAL_LABEL via launchctl kickstart -k $target"
  elif [ "$os" = "linux" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      printf '[dry-run] systemctl --user restart %s\n' "$TERMINAL_UNIT"
      return 0
    fi
    if systemctl --user restart "$TERMINAL_UNIT"; then
      printf 'Restarted %s\n' "$TERMINAL_UNIT"
      return 0
    fi
    die "failed to restart $TERMINAL_UNIT via systemctl --user restart $TERMINAL_UNIT"
  else
    die "restart is only supported on macOS (launchd) and Linux (systemd --user)"
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --prefix)
        [ "$#" -ge 2 ] || die "--prefix requires a value"
        PREFIX_ARG="$2"
        shift 2
        ;;
      --prefix=*)
        PREFIX_ARG="${1#--prefix=}"
        shift
        ;;
      --lines|-n)
        [ "$#" -ge 2 ] || die "$1 requires a positive integer"
        LINES="$2"
        shift 2
        ;;
      --lines=*)
        LINES="${1#--lines=}"
        shift
        ;;
      -n=*)
        LINES="${1#-n=}"
        shift
        ;;
      --follow|-f)
        FOLLOW=1
        shift
        ;;
      --target)
        [ "$#" -ge 2 ] || die "--target requires a value"
        LOG_TARGET="$2"
        shift 2
        ;;
      --target=*)
        LOG_TARGET="${1#--target=}"
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help|help)
        usage
        exit 0
        ;;
      status|doctor|logs|restart)
        if [ -n "$CMD" ]; then
          die "unexpected extra command '$1'"
        fi
        CMD="$1"
        shift
        ;;
      *)
        die "unknown argument: $1 (try --help)"
        ;;
    esac
  done

  if [ -z "$CMD" ]; then
    usage
    exit 0
  fi
  if ! printf '%s' "$LINES" | grep -Eq '^[1-9][0-9]*$'; then
    die "--lines must be a positive integer (got '$LINES')"
  fi
}

main() {
  parse_args "$@"
  local prefix os
  prefix="$(resolve_prefix)"
  os="$(detect_os)"

  case "$CMD" in
    status)  cmd_status "$prefix" "$os" ;;
    doctor)  cmd_doctor "$prefix" "$os" ;;
    logs)    cmd_logs "$prefix" ;;
    restart) cmd_restart "$os" ;;
    *)       die "unknown command: $CMD" ;;
  esac
}

if [ -z "${BASH_SOURCE[0]:-}" ] || [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
