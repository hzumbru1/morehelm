# Overseeker host bootstrap — Windows (PowerShell 5.1+ / PowerShell 7+).
#
# Prepares a Windows machine that will run the Overseeker server with Node:
# checks Node 24+, installs npm workspace dependencies, optionally builds the
# web bundle and typechecks, and prints the optional Open Terminal setup for
# using this machine as a device host.
#
# Usage (from the repo root, in PowerShell):
#   .\scripts\host\bootstrap.ps1                  # install deps + summary
#   .\scripts\host\bootstrap.ps1 -Build           # also typecheck + build the SPA
#   .\scripts\host\bootstrap.ps1 -OpenTerminal    # also install Open Terminal
#
# It never edits package.json/lock files (uses `npm ci`) and never changes
# firewall rules or services; those stay explicit steps.
[CmdletBinding()]
param(
  [switch]$Build,
  [switch]$OpenTerminal
)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $Root

# Open Terminal is pinned to the installers' version ($OpenTerminalVersion
# in scripts\install\install.ps1 is the source of truth): a device runtime
# holding a shell-equivalent token must not float to whatever PyPI serves.
$OpenTerminalVersion = '0.18.9'

function Say([string]$Message) {
  Write-Host ""
  Write-Host "==> $Message" -ForegroundColor Cyan
}

Say "Checking Node.js (need 24+)"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error "node not found. Install Node 24+ first (winget install OpenJS.NodeJS.LTS, or https://nodejs.org)."
  exit 1
}
$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 24) {
  Write-Error "Node $(node -v) is too old; Overseeker needs Node 24+."
  exit 1
}
node -v
npm -v

if (-not (Test-Path (Join-Path $Root 'package-lock.json'))) {
  Write-Error "package-lock.json missing — run this from the Overseeker checkout."
  exit 1
}

Say "Installing npm workspace dependencies (npm ci)"
npm ci
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($Build) {
  Say "Typechecking server + web"
  npm run typecheck
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Say "Building the web bundle (apps\web\dist)"
  npm run build -w apps/web
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if ($OpenTerminal) {
  Say "Installing Open Terminal (device runtime)"
  $uv = Get-Command uv -ErrorAction SilentlyContinue
  if ($uv) {
    uv tool install "open-terminal==$OpenTerminalVersion"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  } else {
    $pipx = Get-Command pipx -ErrorAction SilentlyContinue
    if ($pipx) {
      pipx install "open-terminal==$OpenTerminalVersion"
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } else {
      Write-Error "Install 'uv' (winget install astral-sh.uv) or 'pipx', then re-run: uv tool install open-terminal==$OpenTerminalVersion"
      exit 1
    }
  }
}

Say "Done"
Write-Host @"
Next steps (PowerShell):
  1. Start the API:         npm run dev:server          (http://127.0.0.1:8787)
     or production-ish:     npm start -w apps/server
  2. Web UI in dev:         npm run dev:web             (http://127.0.0.1:5173)
     or serve apps\web\dist with the server / a static host.
  3. Durable database:      `$env:DATABASE_URL='postgres://overseeker:overseeker@localhost:5432/overseeker'
     (unset means embedded in-memory PGlite; data is lost on restart)
  4. Device host (optional): open-terminal run --host 127.0.0.1 --port 18080 --api-key `$env:OPEN_TERMINAL_API_KEY
     then register it in Devices (kind: open-terminal, base URL + token).
See docs/cross-platform.md for Docker, Tailscale, Windows and backup details.
"@
