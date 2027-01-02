#!/usr/bin/env bash
# MoreHelm unified uninstaller for macOS and Linux.
#
# Supports removing the Node background service, the Desktop app, or both together:
#   uninstall.sh --scope node|app|all [--purge] [--include-hub] [--prefix DIR] [--yes] [--dry-run]
#
# Without --scope on an interactive terminal, prompts for what to remove.
# Without --purge, removes services/app binaries while keeping ~/.morehelm data & backups.
set -euo pipefail

SCOPE=""
PREFIX="${HOME}/.morehelm"
PURGE=0
INCLUDE_HUB=0
ASSUME_YES=0
DRY_RUN=0

usage() {
  cat <<'EOF'
MoreHelm uninstaller (macOS / Linux)

Usage:
  uninstall.sh [options]

Options:
  --scope node|app|all   What to uninstall:
                           node  Stop & remove Open Terminal + Node Tunnel services
                           app   Remove the MoreHelm Desktop app
                           all   Remove both Node services and the Desktop app
  --include-hub          Also stop & remove the local Hub server service (node/all scopes)
  --purge                Also delete data/config directories (e.g. ~/.morehelm, app data)
  --prefix DIR           MoreHelm install prefix (default: ~/.morehelm)
  --yes, -y              Skip interactive confirmation prompts
  --dry-run              Print actions without modifying anything
  --help, -h             Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --scope)
      [[ $# -ge 2 ]] || { echo "Error: --scope requires a value (node, app, or all)" >&2; exit 2; }
      SCOPE="$2"
      shift 2
      ;;
    --scope=*)
      SCOPE="${1#--scope=}"
      shift
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "Error: --prefix requires a directory path" >&2; exit 2; }
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#--prefix=}"
      shift
      ;;
    --purge)
      PURGE=1
      shift
      ;;
    --keep-data)
      PURGE=0
      shift
      ;;
    --include-hub)
      INCLUDE_HUB=1
      shift
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

OS_NAME="$(uname -s)"
case "${OS_NAME}" in
  Darwin) PLATFORM="macos" ;;
  Linux)  PLATFORM="linux" ;;
  *)      echo "Error: unsupported OS '${OS_NAME}' (use uninstall.ps1 on Windows)" >&2; exit 1 ;;
esac

if [[ -z "${SCOPE}" ]]; then
  if [[ -t 0 && ${ASSUME_YES} -eq 0 ]]; then
    echo "What would you like to uninstall?"
    echo "  1) Node service only (Open Terminal + Node Tunnel)"
    echo "  2) Desktop app only (MoreHelm app)"
    echo "  3) Both Node service and Desktop app"
    printf "Choose [1-3]: "
    read -r choice
    case "${choice}" in
      1) SCOPE="node" ;;
      2) SCOPE="app" ;;
      3) SCOPE="all" ;;
      *) echo "Cancelled." >&2; exit 1 ;;
    esac
  else
    echo "Error: --scope (node|app|all) is required in non-interactive mode." >&2
    exit 2
  fi
fi

case "${SCOPE}" in
  node|app|all) ;;
  *) echo "Error: invalid --scope '${SCOPE}' (expected node, app, or all)" >&2; exit 2 ;;
esac

# Refuse dangerous purge paths (root or $HOME itself).
if [[ ${PURGE} -eq 1 ]]; then
  case "${PREFIX}" in
    ""|"/"|"${HOME}"|"${HOME}/")
      echo "Error: refusing to purge unsafe prefix '${PREFIX}'." >&2
      exit 2
      ;;
  esac
fi

# Without a terminal there is nobody to ask, so a piped run must say --yes.
if [[ ${ASSUME_YES} -eq 0 && ${DRY_RUN} -eq 0 && ! -t 0 ]]; then
  echo "Error: not a terminal; add --yes to uninstall without being asked." >&2
  exit 2
fi

# Purge deletes a whole folder: be sure it is ours, and that no hub lives in it.
if [[ ${PURGE} -eq 1 && "${SCOPE}" != "app" && -e "${PREFIX}" ]]; then
  if [[ ! -d "${PREFIX}/etc" || ! -d "${PREFIX}/bin" ]]; then
    echo "Error: '${PREFIX}' does not look like a MoreHelm install; not purging it." >&2
    exit 2
  fi
  if [[ ${INCLUDE_HUB} -eq 0 ]] && { [[ -f "${PREFIX}/etc/hub.env" ]] || [[ -n "$(ls -A "${PREFIX}/data" 2>/dev/null)" ]]; }; then
    echo "Error: '${PREFIX}' holds a hub's database and keys. Drop --purge to keep them, or add --include-hub to delete the hub too." >&2
    exit 2
  fi
fi

run_cmd() {
  if [[ ${DRY_RUN} -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

remove_path() {
  local target="$1"
  if [[ ${DRY_RUN} -eq 1 ]]; then
    echo "[dry-run] rm -rf ${target}"
    return 0
  fi
  if [[ -e "${target}" || -L "${target}" ]]; then
    rm -rf "${target}"
    echo "Removed ${target}"
  fi
}

if [[ ${ASSUME_YES} -eq 0 && ${DRY_RUN} -eq 0 && -t 0 ]]; then
  echo "Plan:"
  echo "  Scope:       ${SCOPE}"
  echo "  Platform:    ${PLATFORM}"
  echo "  Prefix:      ${PREFIX}"
  echo "  Include Hub: $([[ ${INCLUDE_HUB} -eq 1 ]] && echo yes || echo no)"
  echo "  Purge data:  $([[ ${PURGE} -eq 1 ]] && echo yes || echo no)"
  printf "Continue? [y/N]: "
  read -r confirm
  case "${confirm}" in
    y|Y|yes|YES) ;;
    *) echo "Cancelled."; exit 0 ;;
  esac
fi

uninstall_node_macos() {
  local uid
  uid="$(id -u)"
  local labels=("dev.morehelm.node-tunnel" "dev.morehelm.open-terminal")
  if [[ ${INCLUDE_HUB} -eq 1 ]]; then
    labels+=("dev.morehelm.server")
  fi
  for label in "${labels[@]}"; do
    run_cmd launchctl bootout "gui/${uid}/${label}" 2>/dev/null || true
    remove_path "${HOME}/Library/LaunchAgents/${label}.plist"
  done
  if [[ ${INCLUDE_HUB} -eq 0 && -f "${HOME}/Library/LaunchAgents/dev.morehelm.server.plist" ]]; then
    echo "Note: kept local Hub service (dev.morehelm.server). Pass --include-hub to remove it too."
  fi
}

uninstall_node_linux() {
  local units=("morehelm-node-tunnel.service" "morehelm-open-terminal.service")
  if [[ ${INCLUDE_HUB} -eq 1 ]]; then
    units+=("morehelm-server.service")
  fi
  if command -v systemctl >/dev/null 2>&1; then
    run_cmd systemctl --user disable --now "${units[@]}" 2>/dev/null || true
  fi
  for unit in "${units[@]}"; do
    remove_path "${HOME}/.config/systemd/user/${unit}"
  done
  if command -v systemctl >/dev/null 2>&1; then
    run_cmd systemctl --user daemon-reload 2>/dev/null || true
  fi
  if [[ ${INCLUDE_HUB} -eq 0 && -f "${HOME}/.config/systemd/user/morehelm-server.service" ]]; then
    echo "Note: kept local Hub service (morehelm-server.service). Pass --include-hub to remove it too."
  fi
}

stop_lingering_node_processes() {
  if [[ ${DRY_RUN} -eq 1 ]]; then
    echo "[dry-run] stop lingering node-tunnel.mjs and open-terminal processes"
    return 0
  fi
  local pid_file="${PREFIX}/etc/node-tunnel.pid"
  if [[ -f "${pid_file}" ]]; then
    local pid
    pid="$(grep -oE '[0-9]+' "${pid_file}" | head -n 1 || true)"
    # The number may belong to something else by now.
    if [[ -n "${pid}" ]] && ps -p "${pid}" -o command= 2>/dev/null | grep -q 'node-tunnel'; then
      kill "${pid}" 2>/dev/null || true
    fi
    rm -f "${pid_file}"
  fi
  if command -v pkill >/dev/null 2>&1; then
    # Only this user's processes that run from this install.
    local escaped
    escaped="$(printf '%s' "${PREFIX}" | sed 's/[][\.*^$+?(){}|]/\\&/g')"
    pkill -u "$(id -u)" -f "${escaped}/.*(node-tunnel\.mjs|open-terminal)" 2>/dev/null || true
  fi
}

uninstall_node() {
  echo "==> Uninstalling MoreHelm Node service"
  if [[ "${PLATFORM}" == "macos" ]]; then
    uninstall_node_macos
  else
    uninstall_node_linux
  fi
  stop_lingering_node_processes
  if [[ ${PURGE} -eq 1 ]]; then
    remove_path "${PREFIX}"
  else
    echo "Kept data directory ${PREFIX} (pass --purge to delete it)."
  fi
}

uninstall_app_macos() {
  echo "==> Uninstalling MoreHelm Desktop app (macOS)"
  if command -v osascript >/dev/null 2>&1; then
    run_cmd osascript -e 'tell application "MoreHelm" to quit' 2>/dev/null || true
  fi
  remove_path "/Applications/MoreHelm.app"
  remove_path "${HOME}/Applications/MoreHelm.app"
  if [[ ${PURGE} -eq 1 ]]; then
    remove_path "${HOME}/Library/Application Support/dev.morehelm.desktop"
    remove_path "${HOME}/Library/Caches/dev.morehelm.desktop"
    remove_path "${HOME}/Library/Preferences/dev.morehelm.desktop.plist"
    remove_path "${HOME}/Library/WebKit/dev.morehelm.desktop"
  else
    echo "Kept Desktop app settings in ~/Library/Application Support/dev.morehelm.desktop (pass --purge to delete)."
  fi
}

uninstall_app_linux() {
  echo "==> Uninstalling MoreHelm Desktop app (Linux)"
  if command -v pkill >/dev/null 2>&1; then
    run_cmd pkill -x "morehelm-desktop" 2>/dev/null || true
  fi
  remove_path "${HOME}/.local/bin/morehelm-desktop"
  remove_path "${HOME}/.local/share/applications/morehelm.desktop"
  remove_path "${HOME}/.local/share/applications/morehelm-desktop.desktop"
  if [[ ${PURGE} -eq 1 ]]; then
    remove_path "${HOME}/.config/dev.morehelm.desktop"
    remove_path "${HOME}/.local/share/dev.morehelm.desktop"
    remove_path "${HOME}/.cache/dev.morehelm.desktop"
  else
    echo "Kept Desktop app settings in ~/.config/dev.morehelm.desktop (pass --purge to delete)."
  fi
}

uninstall_app() {
  if [[ "${PLATFORM}" == "macos" ]]; then
    uninstall_app_macos
  else
    uninstall_app_linux
  fi
}

case "${SCOPE}" in
  node)
    uninstall_node
    ;;
  app)
    uninstall_app
    ;;
  all)
    uninstall_node
    uninstall_app
    ;;
esac

echo "MoreHelm uninstall complete (scope: ${SCOPE})."
