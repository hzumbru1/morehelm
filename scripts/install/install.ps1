#Requires -Version 5.1
<#
.SYNOPSIS
    One-command Windows installer for a MoreHelm hub or device node.

.DESCRIPTION
    Installs (or updates) MoreHelm on Windows without administrator rights
    wherever possible:

      1. clones or updates the repository into %USERPROFILE%\.morehelm\src
         using git (legacy src\morehelm checkouts remain supported);
      2. ensures Node.js 24.9+ (an existing install, winget's OpenJS.NodeJS.LTS,
         or the official per-user zip under %USERPROFILE%\.morehelm\node);
      3. runs "npm ci" and builds the web bundle when this machine is a hub;
      4. installs uv (a pinned release zip, SHA-256 verified against the
         checksum Astral publishes with it) and the open-terminal tool, and
         generates/reuses an API key;
      5. for a fresh hub, generates/reuses 32-byte INSTANCE_SECRET_KEY and
         MOREHELM_SETUP_TOKEN values in etc\hub.env (current-user-only ACL),
         disables later public registration/local PTY by default, and shows the
         setup token once; existing hub secrets are never rotated;
      6. registers per-user Scheduled Tasks that start at logon and run
         src\scripts\install\windows-task.ps1:
           - hub:  "MoreHelm Server" (HOST=127.0.0.1, PORT=8787, file-backed
                   PGlite in %USERPROFILE%\.morehelm\data) and
                   "MoreHelm Open Terminal" (127.0.0.1:18080);
           - node: "MoreHelm Open Terminal" only.

    Re-running the same command is safe: it briefly stops the tasks it manages
    (Windows locks loaded executables and node_modules), updates the checkout
    with a fast-forward-only git update, reinstalls dependencies, reuses all keys and
    restarts the tasks. Services the installer does not own are left alone. For a
    production update with database/config backup and rollback, use scripts\update\.

    No administrator rights are needed for the source checkout, the Node zip,
    uv, Open Terminal or per-user Scheduled Tasks. winget is only used when the
    shell is already elevated (the Node.js MSI is machine-wide).

.PARAMETER Source
    Optional path to a local MoreHelm checkout (repository root or legacy
    morehelm\ subdirectory). When set, the installer skips git clone/fetch
    and builds this checkout.

.PARAMETER Mode
    hub  - MoreHelm server plus Open Terminal on this machine.
    node - Open Terminal only; register it from the hub's Devices page.

.PARAMETER DryRun
    Print every action that would be taken and change nothing.

.PARAMETER InstallRoot
    State directory. Default: %USERPROFILE%\.morehelm.

.PARAMETER Repo
    GitHub repository to clone. Default: hzumbru1/morehelm.

.PARAMETER Ref
    Branch to check out and update. Default: main.

.PARAMETER ServerPort
    Hub server port (loopback only). Default: 8787.

.PARAMETER TerminalPort
    Open Terminal port (loopback only). Default: 18080.

.PARAMETER TerminalBind
    Open Terminal bind address. Node mode defaults to Tailscale IPv4 when
    available; hub mode stays on loopback.

.PARAMETER PublicUrl
    Public HTTP(S) origin for the hub. Persisted in the protected hub.env,
    never in Scheduled Task arguments. HTTPS on the loopback hub also sets
    TRUST_PROXY=loopback. MOREHELM_PUBLIC_URL is an environment override.

.PARAMETER Hub
    Hub base URL for pairing (node mode, with -PairCode), e.g.
    http://<hub-tailnet-ip>:8787.

.PARAMETER JoinFile
    Path to a morehelm-join.json (node mode). Supplies the hub address, an
    enrollment key and optionally a Cloudflare Access token, in place of -Hub
    and -PairCode. You are asked to confirm the hub unless -NonInteractive.

.PARAMETER PairCode
    One-time pairing code from the hub's Devices panel (node mode). After
    installing, this node registers itself with the hub and appears in
    Devices - no form entry. Without it, the installer prints a pairing
    string to paste into the Devices panel instead.

.PARAMETER OpenTerminalApiKey
    Not accepted. Set MOREHELM_OPEN_TERMINAL_API_KEY to use your own key instead
    of the stored/generated one. The key is written to %USERPROFILE%\.morehelm\open-terminal.key.

.PARAMETER NodeInstall
    auto (default): reuse a suitable Node, otherwise the per-user zip when not
    elevated and winget when elevated. winget / zip force one method.

.PARAMETER Sandbox
    Node sandbox isolation level:
      none (default) - full host access (required for live SolidWorks / Autodesk COM).
      read-only      - container sandbox mounting -SandboxRoot read-only.
      workspace      - container sandbox mounting -SandboxRoot read-write.

.PARAMETER SandboxBackend
    Sandbox backend: auto (default), container (Docker Desktop / WSL2 or Podman),
    or os-native (unsupported on Windows; fails closed with remediation).

.PARAMETER SandboxNetwork
    Sandbox outbound network policy: full (default, filesystem-isolated
    container with loopback/Tailscale -p port binding), none (rejected for
    Windows containers; macOS Seatbelt loopback-only), or allowlist (rejected
    until enforced).

.PARAMETER SandboxRoot
    Absolute Windows workspace directory to mount when -Sandbox is read-only or
    workspace (must not be a drive root like C:\ or a home directory like
    C:\Users\demo).

.PARAMETER AcceptAll
    Check all administrator-only prerequisites up front (missing Git, missing
    Node.js when winget is used, and the inbound Windows Firewall rule for
    Tailscale node access) and install every needed item in one single upfront
    administrator prompt (or inline when already elevated). MoreHelm state
    (%USERPROFILE%\.morehelm), uv, Open Terminal, OpenCode, keys, and per-user
    logon tasks stay strictly under the invoking user's normal account.
    Alias: -InstallAll.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode hub

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode node -AcceptAll -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode hub -Source (Get-Location)

.NOTES
    Windows PowerShell 5.1 and PowerShell 7 are both supported. The script is
    ASCII-only so Windows PowerShell parses it without a BOM.
#>
[CmdletBinding()]
param(
    [ValidateSet('hub', 'node')]
    [string]$Mode = 'hub',

    [switch]$DryRun,

    [string]$InstallRoot = '',

    [string]$Repo = 'hzumbru1/morehelm',

    [string]$Ref = 'main',

    [string]$Source = '',

    [ValidateRange(1, 65535)]
    [int]$ServerPort = 8787,

    [ValidateRange(1, 65535)]
    [int]$TerminalPort = 18080,

    [string]$TerminalBind = '',

    [string]$PublicUrl = '',

    [string]$Hub = '',

    [string]$PairCode = '',

    [string]$JoinFile = '',

    [ValidateSet('auto', 'tunnel', 'direct')]
    [string]$Transport = 'auto',

    [string]$DeviceId = '',

    [string]$TunnelToken = '',

    [string]$OpenTerminalApiKey = '',

    [string]$OpenTerminalCorsOrigins = '',

    [ValidateSet('auto', 'winget', 'zip')]
    [string]$NodeInstall = 'auto',

    [switch]$AllowLocalTerminal,

    [switch]$NoAutoConnectTerminal,

    [switch]$NonInteractive,

    [Alias('InstallAll')]
    [switch]$AcceptAll,

    [ValidateSet('none', 'read-only', 'workspace')]
    [string]$Sandbox = 'none',

    [ValidateSet('auto', 'container', 'os-native')]
    [string]$SandboxBackend = 'auto',

    [ValidateSet('none', 'allowlist', 'full')]
    [string]$SandboxNetwork = 'full',

    [string]$SandboxRoot = '',

    # Set up Codex although its program is not installed (~400 MB).
    [switch]$WithCodex,

    # Set up Gemini CLI (@google/gemini-cli) although gemini is not installed.
    [switch]$WithGemini
)

$ErrorActionPreference = 'Stop'

# Task names and defaults shared with scripts\install\windows-task.ps1 (the
# launcher the tasks run). Keep them in sync if they are ever renamed.
$ServerTaskName = 'MoreHelm Server'
$TerminalTaskName = 'MoreHelm Open Terminal'
$MinimumNodeVersion = [version]'24.9.0'
# Open Terminal is pinned: the device runtime holds a shell-equivalent token,
# so installs must not float to whatever PyPI serves that day. Bump this one
# variable (and the matching constant in install.sh) to move every install.
$OpenTerminalVersion = '0.18.9'
# uv is pinned and checksum-verified like the Node zip (D-7): the bootstrap
# used to run Astral's unversioned installer script (or winget's floating
# latest). Bump this one variable (and the matching constant in
# install.sh) to move every install.
$UvVersion = '0.13.15'
# OpenCode runs the agent. Pinned like the rest; npm verifies the package's
# integrity hash. Keep it on the 2.x line the hub writes config for, and equal
# to OPENCODE_VERSION in install.sh.
$OpenCodeVersion = '2.6.7'

# ---------------------------------------------------------------------------
# Output helpers
# ---------------------------------------------------------------------------

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Detail([string]$Message) {
    Write-Host "    $Message"
}

function Write-Plan([string]$Message) {
    Write-Host "    [dry-run] $Message" -ForegroundColor Yellow
}

function Write-Warn([string]$Message) {
    Write-Host "    warning: $Message" -ForegroundColor Yellow
}

function Assert-LastExit([string]$What, [string]$Hint = '') {
    if ($LASTEXITCODE -ne 0) {
        $message = "$What failed (exit code $LASTEXITCODE)."
        if ($Hint -ne '') { $message = "$message $Hint" }
        throw $message
    }
}

# Windows PowerShell 5.1 treats any native stderr line as a terminating
# NativeCommandError when $ErrorActionPreference is 'Stop' and stderr is
# redirected or piped (for example, `uv tool list` writes "No tools installed"
# to stderr while exiting 0). Run native tools under 'Continue' and check
# $LASTEXITCODE explicitly instead.
function Invoke-NativeCapture([string]$Exe, [string[]]$Arguments) {
    $previousPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = 0
        return ((& $Exe @Arguments 2>$null) | Out-String)
    } finally {
        $ErrorActionPreference = $previousPref
    }
}

function Invoke-NativeCommand([string]$Exe, [string[]]$Arguments) {
    $previousPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = 0
        & $Exe @Arguments
    } finally {
        $ErrorActionPreference = $previousPref
    }
}

# ---------------------------------------------------------------------------
# Environment helpers
# ---------------------------------------------------------------------------

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object -TypeName System.Security.Principal.WindowsPrincipal -ArgumentList $identity
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Tailscale gives every device an address in 100.64.0.0/10, excluding
# Tailscale MagicDNS (100.100.100.100) and cloud IMDS (100.100.100.200).
function Test-TailnetAddress([string]$Address) {
    if ([string]::IsNullOrWhiteSpace($Address)) { return $false }
    $trimmed = $Address.Trim()
    if ($trimmed -eq '100.100.100.100' -or $trimmed -eq '100.100.100.200') { return $false }
    $parsed = $null
    if (-not [Net.IPAddress]::TryParse($trimmed, [ref]$parsed)) { return $false }
    if ($parsed.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    $bytes = $parsed.GetAddressBytes()
    return ($bytes[0] -eq 100 -and $bytes[1] -ge 64 -and $bytes[1] -le 127)
}

function Get-HubTailnetAddress([string]$HubUrl) {
    try {
        foreach ($address in [Net.Dns]::GetHostAddresses(([Uri]$HubUrl).Host)) {
            if (Test-TailnetAddress $address.ToString()) { return $address.ToString() }
        }
    } catch { }
    return $null
}

# Detect this machine's Tailscale IPv4 across x64, ARM64, WOW64, Store installs,
# and directly from the Windows IP stack when tailscale.exe is not on PATH.
function Find-TailscaleIpv4 {
    $candidates = @()
    $fromPath = Get-CommandPath 'tailscale.exe'
    if ($fromPath) { $candidates += $fromPath }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe') }
    if ($env:ProgramW6432) { $candidates += (Join-Path $env:ProgramW6432 'Tailscale\tailscale.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Tailscale\tailscale.exe') }

    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if (-not $candidate -or -not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        try {
            $rawIp = (Invoke-NativeCapture $candidate @('ip', '-4')).Trim()
            if ($LASTEXITCODE -eq 0 -and $rawIp) {
                foreach ($line in ($rawIp -split "`r?`n")) {
                    $ip = $line.Trim()
                    if (Test-TailnetAddress $ip) { return $ip }
                }
            }
        } catch { }
    }

    try {
        $addrs = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
            $_.IPAddress -and (Test-TailnetAddress $_.IPAddress)
        })
        $preferred = @($addrs | Where-Object { $_.InterfaceAlias -match '(?i)tailscale' })
        if ($preferred.Count -gt 0) { return [string]$preferred[0].IPAddress }
        if ($addrs.Count -gt 0) { return [string]$addrs[0].IPAddress }
    } catch { }

    try {
        $preferredNicIp = $null
        $fallbackNicIp = $null
        foreach ($nic in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            $isTailscaleNic = ($nic.Name -match '(?i)tailscale') -or ($nic.Description -match '(?i)tailscale|wireguard')
            foreach ($uni in $nic.GetIPProperties().UnicastAddresses) {
                if ($uni.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
                $ip = $uni.Address.ToString()
                if (-not (Test-TailnetAddress $ip)) { continue }
                if ($isTailscaleNic) {
                    $preferredNicIp = $ip
                    break
                }
                if (-not $fallbackNicIp) { $fallbackNicIp = $ip }
            }
            if ($preferredNicIp) { break }
        }
        if ($preferredNicIp) { return $preferredNicIp }
        if ($fallbackNicIp) { return $fallbackNicIp }
    } catch { }

    return $null
}

# Windows Firewall blocks the hub from a device's Open Terminal until a rule
# allows it. Creating one needs administrator rights, which the rest of the
# install does not, so Windows asks for this step alone.
function Add-TerminalFirewallRule([string]$BindHost, [int]$Port, [string]$HubUrl, [switch]$CanPrompt) {
    if (-not (Test-TailnetAddress $BindHost)) { return }
    $name = 'MoreHelm Open Terminal'
    $hubAddress = Get-HubTailnetAddress $HubUrl
    $remote = if ($hubAddress) { $hubAddress } else { '100.64.0.0/10' }
    try {
        foreach ($rule in @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)) {
            if ($rule.PSObject.Properties['Enabled'] -and "$($rule.Enabled)" -notin @('True', '1')) { continue }
            if ($rule.PSObject.Properties['Direction'] -and "$($rule.Direction)" -notin @('Inbound', '1')) { continue }
            if ($rule.PSObject.Properties['Action'] -and "$($rule.Action)" -notin @('Allow', '2')) { continue }
            if ($rule.PSObject.Properties['Profile'] -and "$($rule.Profile)" -notin @('Any', '0') -and "$($rule.Profile)" -notmatch '(?i)Public') { continue }
            if ("$(($rule | Get-NetFirewallPortFilter).LocalPort)" -ne "$Port") { continue }
            # Without the hub's address, an existing rule is kept rather than widened.
            if (-not $hubAddress -or @(($rule | Get-NetFirewallAddressFilter).RemoteAddress) -contains $hubAddress) { return }
        }
    } catch { }
    $create = "New-NetFirewallRule -DisplayName '$name' -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress $remote -Action Allow -Profile Any"
    $replace = "Remove-NetFirewallRule -DisplayName '$name' -ErrorAction SilentlyContinue; $create"
    try {
        if (Test-IsAdministrator) {
            if (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -DisplayName $name }
            New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress $remote -Action Allow -Profile Any | Out-Null
        } elseif ($CanPrompt) {
            Write-Detail 'Windows will ask for permission to let your MoreHelm hub reach this computer.'
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("`$ErrorActionPreference = 'Stop'; $replace"))
            $elevated = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile', '-EncodedCommand', $encoded
            if ($elevated.ExitCode -ne 0) { throw "exit code $($elevated.ExitCode)" }
        } else {
            Write-Warn "Your hub cannot reach this computer until the firewall allows it. In PowerShell as administrator, run: $create"
            return
        }
        Write-Detail "firewall: $remote can reach port $Port"
    } catch {
        Write-Warn "Could not add the firewall rule ($($_.Exception.Message)). In PowerShell as administrator, run: $create"
    }
}

# Read-only check returning the firewall rule needed for Tailscale node access,
# or $null when loopback/LAN or when a matching rule already exists.
function Get-TerminalFirewallRulePlan {
    param(
        [string]$BindHost,
        [int]$Port,
        [string]$HubUrl
    )
    if (-not (Test-TailnetAddress $BindHost)) { return $null }
    $name = 'MoreHelm Open Terminal'
    $hubAddress = Get-HubTailnetAddress $HubUrl
    $remote = if ($hubAddress) { $hubAddress } else { '100.64.0.0/10' }
    if ($remote -notmatch '^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|100\.64\.0\.0/10)$') {
        return $null
    }
    try {
        foreach ($rule in @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)) {
            if ($rule.PSObject.Properties['Enabled'] -and "$($rule.Enabled)" -notin @('True', '1')) { continue }
            if ($rule.PSObject.Properties['Direction'] -and "$($rule.Direction)" -notin @('Inbound', '1')) { continue }
            if ($rule.PSObject.Properties['Action'] -and "$($rule.Action)" -notin @('Allow', '2')) { continue }
            if ($rule.PSObject.Properties['Profile'] -and "$($rule.Profile)" -notin @('Any', '0') -and "$($rule.Profile)" -notmatch '(?i)Public') { continue }
            if ("$(($rule | Get-NetFirewallPortFilter).LocalPort)" -ne "$Port") { continue }
            # Without the hub's address, an existing rule is kept rather than widened.
            if (-not $hubAddress -or @(($rule | Get-NetFirewallAddressFilter).RemoteAddress) -contains $hubAddress) {
                return $null
            }
        }
    } catch { }
    $create = "New-NetFirewallRule -DisplayName '$name' -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress $remote -Action Allow -Profile Any"
    $replace = "Remove-NetFirewallRule -DisplayName '$name' -ErrorAction SilentlyContinue; $create"
    return [pscustomobject]@{
        DisplayName = $name
        Port = $Port
        RemoteAddress = $remote
        CreateCommand = $create
        ReplaceCommand = $replace
    }
}

# Determine which machine-wide administrator prerequisites are actually missing
# before making any changes. User-scoped state (%USERPROFILE%\.morehelm), uv,
# Open Terminal, OpenCode, keys, and per-user logon tasks are never included.
function Get-AdminPrerequisitePlan {
    param(
        [string]$RootPath,
        [bool]$IsHub,
        [bool]$LocalSource,
        [bool]$ServerTaskExists,
        [string]$SandboxMode,
        [string]$NodePreference,
        [string]$TerminalBindHost,
        [int]$TerminalPort,
        [string]$HubUrl,
        [bool]$SkipFirewall = $false,
        [bool]$NeedsNode = $false
    )
    $steps = @()
    $winget = Get-CommandPath 'winget.exe'

    $needsGit = (-not $LocalSource) -and (-not (Find-GitExe))
    if ($needsGit) {
        if ($winget) {
            $steps += [pscustomobject]@{
                Id = 'git'
                Label = 'Install Git (winget: Git.Git)'
                Kind = 'winget'
                PackageId = 'Git.Git'
            }
        } else {
            $steps += [pscustomobject]@{
                Id = 'git-missing-winget'
                Label = 'Git is missing and winget is unavailable (install manually from https://git-scm.com/download/win)'
                Kind = 'warning'
            }
        }
    }

    $needsNode = ($IsHub -or $ServerTaskExists -or $NeedsNode -or ($SandboxMode -eq 'none' -and -not (Find-OpenCodeExe $RootPath))) -and (-not (Find-NodeExe -RootPath $RootPath))
    $wantsWingetNode = ($NodePreference -eq 'winget') -or ($NodePreference -eq 'auto' -and [bool]$winget)
    if ($needsNode -and $wantsWingetNode) {
        if ($winget) {
            $steps += [pscustomobject]@{
                Id = 'node'
                Label = 'Install Node.js LTS (winget: OpenJS.NodeJS.LTS)'
                Kind = 'winget'
                PackageId = 'OpenJS.NodeJS.LTS'
            }
        } else {
            $steps += [pscustomobject]@{
                Id = 'node-missing-winget'
                Label = 'Node.js winget install requested but winget is unavailable'
                Kind = 'warning'
            }
        }
    }

    if (-not $IsHub -and -not $SkipFirewall) {
        $fwPlan = Get-TerminalFirewallRulePlan -BindHost $TerminalBindHost -Port $TerminalPort -HubUrl $HubUrl
        if ($fwPlan) {
            $steps += [pscustomobject]@{
                Id = 'firewall'
                Label = ("Add inbound Windows Firewall rule '{0}' (TCP {1} from {2})" -f $fwPlan.DisplayName, $fwPlan.Port, $fwPlan.RemoteAddress)
                Kind = 'firewall'
                DisplayName = $fwPlan.DisplayName
                Port = $fwPlan.Port
                RemoteAddress = $fwPlan.RemoteAddress
                CreateCommand = $fwPlan.CreateCommand
                ReplaceCommand = $fwPlan.ReplaceCommand
            }
        }
    }

    return $steps
}

# Build the PowerShell script executed inside the single upfront elevated helper.
# Only hardcoded machine-wide winget IDs and validated Tailscale firewall rules
# are permitted; agent runtimes and per-user state never execute elevated.
function Build-AdminBatchScript {
    param(
        [Parameter(Mandatory = $true)][object[]]$Steps
    )
    $lines = @(
        '$ErrorActionPreference = ''Continue''',
        '$failures = @()',
        'Write-Host ''Installing MoreHelm system prerequisites...'''
    )
    $hasWinget = (@($Steps | Where-Object { $_.Kind -eq 'winget' }).Count -gt 0)
    if ($hasWinget) {
        $lines += @(
            '$wingetCmd = Get-Command winget.exe -ErrorAction SilentlyContinue',
            '$wingetExe = if ($wingetCmd -and $wingetCmd.Source) { $wingetCmd.Source } else { $null }',
            'if (-not $wingetExe -and $env:LOCALAPPDATA) {',
            '    $candidate = Join-Path $env:LOCALAPPDATA ''Microsoft\WindowsApps\winget.exe''',
            '    if (Test-Path -LiteralPath $candidate) { $wingetExe = $candidate }',
            '}'
        )
    }
    foreach ($step in $Steps) {
        if ($step.Kind -eq 'winget') {
            $pkgId = [string]$step.PackageId
            if ($pkgId -notin @('Git.Git', 'OpenJS.NodeJS.LTS')) {
                throw "Unsupported winget package id in admin batch: $pkgId"
            }
            $lines += @(
                'if (-not $wingetExe) {',
                ("    `$failures += 'winget is not available in the administrator session for {0}'" -f $pkgId),
                '} else {',
                '    $global:LASTEXITCODE = 0',
                ("    & `$wingetExe install --id '{0}' --exact --scope machine --silent --accept-package-agreements --accept-source-agreements" -f $pkgId),
                ("    if (`$LASTEXITCODE -ne 0 -and `$LASTEXITCODE -ne -1978335189 -and `$LASTEXITCODE -ne -1978335135) {{ `$failures += 'winget install {0} failed (exit code ' + `$LASTEXITCODE + ')' }}" -f $pkgId),
                '}'
            )
        } elseif ($step.Kind -eq 'firewall') {
            $port = [int]$step.Port
            $remote = [string]$step.RemoteAddress
            if ($port -lt 1 -or $port -gt 65535) {
                throw "Invalid firewall port in admin batch: $port"
            }
            if ($remote -notmatch '^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|100\.64\.0\.0/10)$') {
                throw "Invalid firewall remote address in admin batch: $remote"
            }
            $lines += @(
                'try {',
                '    $ErrorActionPreference = ''Stop''',
                '    Remove-NetFirewallRule -DisplayName ''MoreHelm Open Terminal'' -ErrorAction SilentlyContinue',
                ("    New-NetFirewallRule -DisplayName 'MoreHelm Open Terminal' -Direction Inbound -Protocol TCP -LocalPort {0} -RemoteAddress '{1}' -Action Allow -Profile Any | Out-Null" -f $port, $remote),
                '} catch {',
                '    $failures += (''firewall rule failed: '' + $_.Exception.Message)',
                '} finally {',
                '    $ErrorActionPreference = ''Continue''',
                '}'
            )
        }
    }
    $lines += @(
        'if ($failures.Count -gt 0) {',
        '    foreach ($f in $failures) { Write-Error $f }',
        '    exit 1',
        '}',
        'exit 0'
    )
    return ($lines -join "`n")
}

# Run all needed machine-wide prerequisites in ONE single upfront UAC prompt
# (or inline if already Administrator), leaving the invoking user's profile and
# agent services strictly unelevated.
function Invoke-AdminPrerequisites {
    param(
        [string]$RootPath,
        [bool]$IsHub,
        [bool]$LocalSource,
        [bool]$ServerTaskExists,
        [string]$SandboxMode,
        [string]$NodePreference,
        [string]$TerminalBindHost,
        [int]$TerminalPort,
        [string]$HubUrl,
        [bool]$SkipFirewall = $false,
        [bool]$NeedsNode = $false,
        [bool]$CanPrompt = $true,
        [switch]$PlanOnly
    )
    $plan = @(Get-AdminPrerequisitePlan `
        -RootPath $RootPath `
        -IsHub $IsHub `
        -LocalSource $LocalSource `
        -ServerTaskExists $ServerTaskExists `
        -SandboxMode $SandboxMode `
        -NodePreference $NodePreference `
        -TerminalBindHost $TerminalBindHost `
        -TerminalPort $TerminalPort `
        -HubUrl $HubUrl `
        -SkipFirewall $SkipFirewall `
        -NeedsNode $NeedsNode)

    $warnings = @($plan | Where-Object { $_.Kind -eq 'warning' })
    $actionable = @($plan | Where-Object { $_.Kind -in @('winget', 'firewall') })
    $actionableIds = @($actionable | ForEach-Object { $_.Id })

    if ($PlanOnly) {
        foreach ($w in $warnings) { Write-Plan "warning: $($w.Label)" }
        if ($actionable.Count -eq 0) {
            Write-Plan 'no administrator prerequisites are needed; no UAC prompt will be shown'
        } else {
            if (Test-IsAdministrator) {
                Write-Plan 'already running as Administrator; would run all needed administrator prerequisites inline without UAC:'
            } else {
                Write-Plan 'would request ONE single upfront administrator prompt (Start-Process powershell.exe -Verb RunAs) for:'
            }
            foreach ($item in $actionable) {
                Write-Plan "  - $($item.Label)"
            }
        }
        Write-Plan ("user-scoped files ({0}), uv, Open Terminal, OpenCode, keys, and logon tasks stay under the invoking user's normal account (never elevated)" -f $RootPath)
        return [pscustomobject]@{
            Attempted = $false
            Declined = $false
            Succeeded = $true
            AttemptedStepIds = @()
            Steps = $actionable
        }
    }

    foreach ($w in $warnings) { Write-Warn $w.Label }
    if (-not $IsHub -and -not $SkipFirewall -and -not (Test-TailnetAddress $TerminalBindHost) -and -not [string]::IsNullOrWhiteSpace($HubUrl)) {
        $isLoopbackHub = $false
        try { $isLoopbackHub = ([Uri]$HubUrl).IsLoopback } catch { }
        if (-not $isLoopbackHub) {
            Write-Warn "Tailscale IPv4 was not detected on this computer (bind stayed $TerminalBindHost), so the Windows Firewall rule for $HubUrl was skipped. Ensure Tailscale is installed and signed in, or pass -TerminalBind <tailnet-ip>."
        }
    }
    if ($actionable.Count -eq 0) {
        if (-not $IsHub -and $SkipFirewall) {
            Write-Detail 'firewall: skipped in outbound tunnel mode (zero inbound ports required)'
        } elseif (-not $IsHub -and (Test-TailnetAddress $TerminalBindHost)) {
            Write-Detail "firewall: existing 'MoreHelm Open Terminal' rule already allows TCP $TerminalPort on Tailscale"
        } elseif (-not $IsHub) {
            Write-Detail "firewall: skipped because Open Terminal binds $TerminalBindHost (not a Tailscale address)"
        }
        Write-Detail 'all administrator prerequisites are already satisfied; no UAC elevation prompt needed'
        return [pscustomobject]@{
            Attempted = $false
            Declined = $false
            Succeeded = $true
            AttemptedStepIds = @()
            Steps = @()
        }
    }

    Write-Detail 'needed administrator prerequisites:'
    foreach ($item in $actionable) {
        Write-Detail "  - $($item.Label)"
    }
    Write-Detail 'MoreHelm state, Open Terminal, OpenCode, keys, and logon tasks will stay under your normal user account.'

    if (Test-IsAdministrator) {
        Write-Detail 'already running as Administrator; applying administrator prerequisites inline'
        $allOk = $true
        foreach ($item in $actionable) {
            if ($item.Kind -eq 'winget') {
                try {
                    if ($item.PackageId -eq 'Git.Git') {
                        $winget = Get-CommandPath 'winget.exe'
                        Invoke-NativeCommand $winget @('install', '--id', 'Git.Git', '--exact', '--scope', 'machine', '--silent', '--accept-package-agreements', '--accept-source-agreements') | Out-Host
                        if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189 -and $LASTEXITCODE -ne -1978335135) {
                            Write-Warn "winget install Git.Git exited with code $LASTEXITCODE"
                            $allOk = $false
                        }
                    } elseif ($item.PackageId -eq 'OpenJS.NodeJS.LTS') {
                        Install-NodeWithWinget
                    }
                } catch {
                    Write-Warn "administrator step '$($item.Label)' failed ($($_.Exception.Message))"
                    $allOk = $false
                }
            } elseif ($item.Kind -eq 'firewall') {
                try {
                    if (Get-NetFirewallRule -DisplayName $item.DisplayName -ErrorAction SilentlyContinue) {
                        Remove-NetFirewallRule -DisplayName $item.DisplayName
                    }
                    New-NetFirewallRule -DisplayName $item.DisplayName -Direction Inbound -Protocol TCP -LocalPort $item.Port -RemoteAddress $item.RemoteAddress -Action Allow -Profile Any | Out-Null
                    Write-Detail "firewall: $($item.RemoteAddress) can reach port $($item.Port)"
                } catch {
                    Write-Warn "Could not add the firewall rule ($($_.Exception.Message)). In PowerShell as administrator, run: $($item.CreateCommand)"
                    $allOk = $false
                }
            }
        }
        Update-ProcessPath
        return [pscustomobject]@{
            Attempted = $true
            Declined = $false
            Succeeded = $allOk
            AttemptedStepIds = $actionableIds
            Steps = $actionable
        }
    }

    if (-not $CanPrompt) {
        Write-Warn 'cannot show an administrator UAC prompt in a non-interactive session; skipping elevated prerequisite batch'
        return [pscustomobject]@{
            Attempted = $true
            Declined = $true
            Succeeded = $false
            AttemptedStepIds = $actionableIds
            Steps = $actionable
        }
    }

    $batchScript = Build-AdminBatchScript -Steps $actionable
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($batchScript))
    $windowsPowerShell = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' } else { '' }
    if (-not $windowsPowerShell -or -not (Test-Path -LiteralPath $windowsPowerShell)) {
        $windowsPowerShell = 'powershell.exe'
    }

    Write-Detail 'Windows will ask ONCE for administrator permission to install the prerequisites above.'
    try {
        $elevated = Start-Process -FilePath $windowsPowerShell -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded
        Update-ProcessPath
        if ($elevated.ExitCode -ne 0) {
            Write-Warn "some administrator prerequisites reported exit code $($elevated.ExitCode); continuing with remaining steps and fallbacks"
            return [pscustomobject]@{
                Attempted = $true
                Declined = $false
                Succeeded = $false
                AttemptedStepIds = $actionableIds
                Steps = $actionable
            }
        }
        Write-Detail 'administrator prerequisites completed'
        return [pscustomobject]@{
            Attempted = $true
            Declined = $false
            Succeeded = $true
            AttemptedStepIds = $actionableIds
            Steps = $actionable
        }
    } catch {
        Write-Warn "Administrator prompt was cancelled or could not start ($($_.Exception.Message)). Continuing without elevated prerequisites."
        return [pscustomobject]@{
            Attempted = $true
            Declined = $true
            Succeeded = $false
            AttemptedStepIds = $actionableIds
            Steps = $actionable
        }
    }
}

function Get-CommandPath([string]$Name) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if ($command -and $command.Source) { return $command.Source }
    return $null
}

# Re-read the machine and user PATH into this process so tools installed by
# winget are usable without opening a new shell.
function Update-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($machinePath) { $parts += $machinePath }
    if ($userPath) { $parts += $userPath }
    if ($parts.Count -gt 0) { $env:Path = ($parts -join ';') }
}

# Persist a directory on the *user* PATH (no administrator needed) and use it
# in the current process. Existing entries are left alone.
function Add-UserPathEntry([string]$Directory) {
    if (-not $Directory) { return }
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if ($userPath) {
        $entries = @($userPath -split ';' | Where-Object { $_ -ne '' })
    }
    $alreadyThere = @($entries | Where-Object { $_ -ieq $Directory }).Count -gt 0
    if (-not $alreadyThere) {
        $newPath = (@($entries) + $Directory) -join ';'
        try {
            [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
            Write-Detail "added $Directory to the user PATH (applies to new terminals)"
        } catch {
            Write-Warn "could not persist $Directory on the user PATH ($($_.Exception.Message)); add it manually if needed"
        }
    }
    $current = @($env:Path -split ';')
    if (-not (@($current | Where-Object { $_ -ieq $Directory }).Count -gt 0)) {
        $env:Path = "$Directory;$env:Path"
    }
}

# ---------------------------------------------------------------------------
# git
# ---------------------------------------------------------------------------

function Find-GitExe {
    $fromPath = Get-CommandPath 'git.exe'
    if ($fromPath) { return $fromPath }
    $candidates = @()
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Git\cmd\git.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe') }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    return $null
}

# The source checkout needs git. winget's installer asks for administrator
# permission itself when it needs it.
function Install-Git {
    $winget = Get-CommandPath 'winget.exe'
    if (-not $winget) { return $null }
    Write-Detail 'git not found; installing it (Windows may ask for permission)'
    Invoke-NativeCommand $winget @('install', '--id', 'Git.Git', '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements') | Out-Host
    Update-ProcessPath
    return Find-GitExe
}

# ---------------------------------------------------------------------------
# Node.js
# ---------------------------------------------------------------------------

function Get-NodeVersion([string]$Exe) {
    if (-not $Exe) { return $null }
    if (-not (Test-Path -LiteralPath $Exe)) { return $null }
    try {
        $raw = (Invoke-NativeCapture $Exe @('-p', 'process.versions.node')).Trim()
        if ($LASTEXITCODE -ne 0) { return $null }
        if (-not $raw) { return $null }
        $first = ($raw -split "`r?`n")[0].Trim()
        if (-not $first) { return $null }
        return [version]$first
    } catch {
        return $null
    }
}

function Get-ExistingNodeInfo {
    $exe = Get-CommandPath 'node.exe'
    if (-not $exe) { return $null }
    $version = Get-NodeVersion $exe
    if (-not $version) { return $null }
    return [pscustomobject]@{ Exe = $exe; Version = $version }
}

# Find a usable Node 24.9+ without installing anything. Checks (in order):
# the path recorded by a previous install, the per-user zip, PATH, and the
# common Program Files locations.
function Find-NodeExe([string]$RootPath) {
    $candidates = @()
    $pointer = Join-Path $RootPath 'node-path.txt'
    if (Test-Path -LiteralPath $pointer) {
        $candidates += ("$(Get-Content -LiteralPath $pointer -TotalCount 1)").Trim()
    }
    $candidates += (Join-Path $RootPath 'node\node.exe')
    $fromPath = Get-CommandPath 'node.exe'
    if ($fromPath) { $candidates += $fromPath }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }

    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        $version = Get-NodeVersion $candidate
        if (-not $version) { continue }
        if ($version -lt $MinimumNodeVersion) {
            Write-Warn "ignoring Node $version at $candidate (need 24.9 or newer)"
            continue
        }
        $resolved = (Resolve-Path -LiteralPath $candidate).Path
        return [pscustomobject]@{ Exe = $resolved; Version = $version }
    }
    return $null
}

function Install-NodeWithWinget {
    $winget = Get-CommandPath 'winget.exe'
    if (-not $winget) { throw 'winget is not available.' }
    Write-Detail 'winget install --id OpenJS.NodeJS.LTS --exact --scope machine --silent --accept-package-agreements --accept-source-agreements'
    Invoke-NativeCommand $winget @('install', '--id', 'OpenJS.NodeJS.LTS', '--exact', '--scope', 'machine', '--silent', '--accept-package-agreements', '--accept-source-agreements')
    Assert-LastExit 'winget install OpenJS.NodeJS.LTS'
}

# Download the official Node.js Windows zip into the user's install root. This
# needs no administrator rights and no winget, so it is the default fallback.
function Install-NodeFromZip([string]$RootPath) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $version = $null
    try {
        $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing -TimeoutSec 60
        $latestLts = $index |
            Where-Object { $_.lts -and ([version]("$($_.version)".TrimStart('v'))) -ge $MinimumNodeVersion } |
            Sort-Object { [version]("$($_.version)".TrimStart('v')) } -Descending |
            Select-Object -First 1
        if ($latestLts) { $version = "$($latestLts.version)" }
    } catch {
        Write-Warn "could not query nodejs.org: $($_.Exception.Message)"
    }
    if (-not $version) {
        $version = 'v24.11.1'
        Write-Warn "falling back to the pinned Node $version download"
    }

    $arch = 'x64'
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
        $arch = 'arm64'
    }
    $zipName = "node-$version-win-$arch.zip"
    $zipUrl = "https://nodejs.org/dist/$version/$zipName"
    $zipPath = Join-Path $env:TEMP $zipName

    Write-Detail "downloading $zipUrl"
    $previousProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 600
    } finally {
        $ProgressPreference = $previousProgress
    }

    # Verify the zip against the official SHASUMS256.txt before expanding it -
    # the same gate install.sh applies to the Node tarball. Fail closed: a
    # fetch failure, a missing entry, or a mismatch aborts the install.
    $sumsUrl = "https://nodejs.org/dist/$version/SHASUMS256.txt"
    Write-Detail "verifying $zipName against $sumsUrl"
    try {
        $sums = Invoke-RestMethod -Uri $sumsUrl -UseBasicParsing -TimeoutSec 60
    } catch {
        throw "Could not fetch SHASUMS256.txt for Node $version ($($_.Exception.Message)); refusing to install an unverified Node.js zip."
    }
    $expectedHash = $null
    foreach ($sumsLine in ("$sums" -split "`n")) {
        $sumsParts = $sumsLine.Trim() -split '\s+'
        if ($sumsParts.Count -ge 2 -and $sumsParts[1] -eq $zipName) {
            $expectedHash = $sumsParts[0].ToLowerInvariant()
            break
        }
    }
    if (-not $expectedHash) {
        throw "No checksum entry for $zipName in SHASUMS256.txt; refusing to install an unverified Node.js zip."
    }
    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 mismatch for ${zipName}: expected $expectedHash, got $actualHash. Delete $zipPath and re-run the installer."
    }
    Write-Detail "checksum verified: $zipName"

    $extractDir = Join-Path $RootPath ("node-extract-" + "$version".TrimStart('v'))
    if (Test-Path -LiteralPath $extractDir) {
        Remove-Item -LiteralPath $extractDir -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $extractDir | Out-Null
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

    $inner = Join-Path $extractDir ("node-{0}-win-{1}" -f $version, $arch)
    if (-not (Test-Path -LiteralPath $inner)) {
        throw "The Node archive did not contain '$inner'; delete $zipPath and re-run the installer."
    }
    $target = Join-Path $RootPath 'node'
    if (Test-Path -LiteralPath $target) {
        try {
            Remove-Item -LiteralPath $target -Recurse -Force
        } catch {
            throw "Could not replace $target because its files are in use ($($_.Exception.Message)). " +
                "Stop the MoreHelm tasks, then re-run the installer."
        }
    }
    Move-Item -LiteralPath $inner -Destination $target
    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue

    $nodeExe = Join-Path $target 'node.exe'
    if (-not (Test-Path -LiteralPath $nodeExe)) {
        throw "The Node zip did not produce '$nodeExe'; delete $target and re-run the installer."
    }
    Set-Content -LiteralPath (Join-Path $RootPath 'node-path.txt') -Value $nodeExe -Encoding ASCII
    Add-UserPathEntry $target
    Write-Detail "Node $version installed at $target"
}

# Ensure a usable Node: reuse, then winget or zip according to -NodeInstall.
function Install-Node([string]$RootPath, [string]$Preference, [switch]$SkipWinget) {
    $elevated = Test-IsAdministrator
    $winget = Get-CommandPath 'winget.exe'

    if ($SkipWinget) {
        if ($Preference -eq 'winget') {
            throw 'Node.js could not be installed via winget in the upfront administrator step; install Node 24.9+ manually or re-run with -NodeInstall zip.'
        }
        Write-Detail 'skipping second winget Node.js attempt after upfront batch; using the per-user zip instead.'
    } else {
        $preferWinget = $false
        if ($Preference -eq 'winget') {
            $preferWinget = $true
        } elseif ($Preference -eq 'auto' -and $elevated -and $winget) {
            $preferWinget = $true
        }

        if ($preferWinget) {
            if (-not $winget) {
                throw 'winget is not available; re-run with -NodeInstall zip or install Node 24.9+ manually from https://nodejs.org.'
            }
            try {
                Install-NodeWithWinget
                Update-ProcessPath
                $installed = Find-NodeExe -RootPath $RootPath
                if ($installed) { return $installed }
                Write-Warn 'winget finished but Node 24.9+ was not found; using the per-user zip instead.'
            } catch {
                if ($Preference -eq 'winget') { throw }
                Write-Warn "winget could not install Node ($($_.Exception.Message)); using the per-user zip instead."
            }
        }
    }

    Install-NodeFromZip -RootPath $RootPath
    $installed = Find-NodeExe -RootPath $RootPath
    if (-not $installed) {
        throw 'Node was installed but node.exe could not be found; delete the node folder under the install root and re-run the installer.'
    }
    return $installed
}

# ---------------------------------------------------------------------------
# OpenCode (runs the agent for Open Terminal)
# ---------------------------------------------------------------------------

# The hub speaks the 2.x config format, so a 1.x copy found on the machine is
# left alone but not used.
function Test-SupportedOpenCode([string]$Exe) {
    if (-not $Exe -or -not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
    try {
        $match = [regex]::Match((Invoke-NativeCapture $Exe @('--version')), '(\d+)\.\d+\.\d+')
        return ($match.Success -and [int]$match.Groups[1].Value -ge 2)
    } catch {
        return $false
    }
}

function Get-OwnOpenCodePath([string]$RootPath) {
    return (Join-Path $RootPath 'opencode\node_modules\@opencode\cli\bin\opencode.exe')
}

function Find-OpenCodeExe([string]$RootPath) {
    $candidates = @((Get-OwnOpenCodePath $RootPath), (Join-Path $HOME '.opencode\bin\opencode.exe'))
    $fromPath = Get-CommandPath 'opencode.exe'
    if ($fromPath) { $candidates += $fromPath }
    foreach ($candidate in $candidates) {
        if (Test-SupportedOpenCode $candidate) { return $candidate }
    }
    return $null
}

# Install Node.js when needed, then OpenCode, and record the program for the
# launcher (windows-task.ps1). Never fatal: without the agent the device still
# pairs, and says what is missing.
function Install-OpenCode([string]$RootPath, [string]$NodePreference, [switch]$SkipWingetNode) {
    try {
        $exe = Find-OpenCodeExe $RootPath
        if (-not $exe) {
            $node = Find-NodeExe -RootPath $RootPath
            if (-not $node) {
                Write-Detail 'no suitable Node.js found; installing it for OpenCode'
                $node = Install-Node -RootPath $RootPath -Preference $NodePreference -SkipWinget:$SkipWingetNode
            }
            $nodeDir = Split-Path -Parent $node.Exe
            $npm = Join-Path $nodeDir 'npm.cmd'
            if (-not (Test-Path -LiteralPath $npm)) { throw "npm.cmd was not found next to $($node.Exe)." }
            $env:Path = "$nodeDir;$env:Path"
            Write-Detail "installing @opencode/cli@$OpenCodeVersion"
            Invoke-NativeCommand $npm @('install', '--global', '--prefix', (Join-Path $RootPath 'opencode'), '--allow-scripts=@opencode/cli', '--no-audit', '--no-fund', "@opencode/cli@$OpenCodeVersion") | Out-Host
            Assert-LastExit 'npm install @opencode/cli'
            $exe = Get-OwnOpenCodePath $RootPath
            if (-not (Test-SupportedOpenCode $exe)) { throw "OpenCode did not start from $exe." }
        }
        Set-Content -LiteralPath (Join-Path $RootPath 'opencode-path.txt') -Value $exe -Encoding UTF8
        Write-Detail "using OpenCode at $exe"
        return $true
    } catch {
        Write-Warn "OpenCode could not be set up ($($_.Exception.Message))"
        return $false
    }
}

function Write-AgentHint {
    Write-Warn 'This device can open terminals and files but cannot run the agent yet, because OpenCode is missing.'
    Write-Detail 'Check the messages above, then re-run the same installer command.'
}

# ---------------------------------------------------------------------------
# uv / Open Terminal / API key
# ---------------------------------------------------------------------------

function Find-UvExe {
    $candidates = @()
    $fromPath = Get-CommandPath 'uv.exe'
    if ($fromPath) { $candidates += $fromPath }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.local\bin\uv.exe') }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\uv.exe') }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.cargo\bin\uv.exe') }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function Install-Uv {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $arch = 'x86_64'
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
        $arch = 'aarch64'
    }
    $zipName = "uv-$arch-pc-windows-msvc.zip"
    $zipUrl = "https://github.com/astral-sh/uv/releases/download/$UvVersion/$zipName"
    $zipPath = Join-Path $env:TEMP $zipName

    Write-Detail "downloading $zipUrl"
    $previousProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 600
    } finally {
        $ProgressPreference = $previousProgress
    }

    # Verify the zip against the SHA-256 Astral publishes next to it before
    # expanding it - the same fail-closed gate Install-NodeFromZip applies.
    $sumsUrl = "$zipUrl.sha256"
    Write-Detail "verifying $zipName against $sumsUrl"
    try {
        $sums = Invoke-RestMethod -Uri $sumsUrl -UseBasicParsing -TimeoutSec 60
    } catch {
        throw "Could not fetch the SHA-256 for uv $UvVersion ($($_.Exception.Message)); refusing to install an unverified uv zip."
    }
    $expectedHash = ("$sums" -split '\s+')[0].ToLowerInvariant()
    if ($expectedHash -notmatch '^[0-9a-f]{64}$') {
        throw "The checksum file for $zipName (uv $UvVersion) held no SHA-256; refusing to install an unverified uv zip."
    }
    $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "SHA-256 mismatch for ${zipName}: expected $expectedHash, got $actualHash. Delete $zipPath and re-run the installer."
    }
    Write-Detail "checksum verified: $zipName"

    $binDir = Join-Path $env:USERPROFILE '.local\bin'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    Expand-Archive -Path $zipPath -DestinationPath $binDir -Force
    Write-Detail "installed uv $UvVersion into $binDir"
}

function Find-OpenTerminalExe([string]$UvExe) {
    $candidates = @()
    if ($UvExe) {
        try {
            $rawBin = (Invoke-NativeCapture $UvExe @('tool', 'dir', '--bin')).Trim()
            if ($LASTEXITCODE -eq 0 -and $rawBin) {
                $binDir = (($rawBin -split "`r?`n") | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 1)
                if ($binDir) {
                    $binDir = "$binDir".Trim()
                    if ($binDir) { $candidates += (Join-Path $binDir 'open-terminal.exe') }
                }
            }
        } catch {
            # Fall through to the well-known locations below.
        }
    }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.local\bin\open-terminal.exe') }
    $fromPath = Get-CommandPath 'open-terminal.exe'
    if ($fromPath) { $candidates += $fromPath }

    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function New-RandomSecret {
    $bytes = New-Object 'byte[]' 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    $base64 = [Convert]::ToBase64String($bytes)
    return $base64.TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Read-ApiKey([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $value = ("$(Get-Content -LiteralPath $Path -TotalCount 1)").Trim()
    if ($value.Length -lt 8) { return $null }
    return $value
}

# Decode installer-style KEY=VALUE assignments without Invoke-Expression,
# dot-sourcing, variable expansion, or command execution. This is deliberately
# compatible with scripts\update\update.ps1 and windows-task.ps1.
function ConvertFrom-EnvValue([string]$Raw) {
    $single = [char]39
    $double = [char]34
    $backslash = [char]92
    $quote = [char]0
    $decoded = ''
    for ($i = 0; $i -lt $Raw.Length; $i++) {
        $ch = $Raw[$i]
        if ($quote -eq $single) {
            if ($ch -eq $single) { $quote = [char]0 } else { $decoded += $ch }
        } elseif ($quote -eq $double) {
            if ($ch -eq $double) {
                $quote = [char]0
            } elseif ($ch -eq $backslash) {
                $i++
                if ($i -ge $Raw.Length) { throw 'Invalid trailing escape in environment value.' }
                $next = $Raw[$i]
                if ($next -eq [char]36 -or $next -eq [char]96 -or $next -eq $double -or $next -eq $backslash) {
                    $decoded += $next
                } else {
                    $decoded += $backslash
                    $decoded += $next
                }
            } else {
                $decoded += $ch
            }
        } else {
            if ($ch -eq $single -or $ch -eq $double) {
                $quote = $ch
            } elseif ($ch -eq $backslash) {
                $i++
                if ($i -ge $Raw.Length) { throw 'Invalid trailing escape in environment value.' }
                $decoded += $Raw[$i]
            } elseif ([char]::IsWhiteSpace($ch)) {
                throw 'Unquoted whitespace in environment value is not supported.'
            } else {
                $decoded += $ch
            }
        }
    }
    if ($quote -ne [char]0) { throw 'Unclosed quote in environment value.' }
    $script:DecodedInstallerEnvValue = $decoded
}

function Read-EnvFile([string]$Path) {
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $values }
    foreach ($line in [IO.File]::ReadLines($Path)) {
        $match = [regex]::Match($line, '^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
        if (-not $match.Success) { continue }
        $key = $match.Groups[2].Value
        try {
            ConvertFrom-EnvValue $match.Groups[3].Value
        } catch {
            throw "Invalid quoting for $key in $Path. Fix that line without sharing its value, then re-run."
        }
        $values[$key] = $script:DecodedInstallerEnvValue
    }
    return $values
}

function ConvertTo-EnvValue([string]$Value) {
    $single = [string][char]39
    # Shell-compatible single-quote escape: close, quote a literal ', reopen.
    return $single + $Value.Replace($single, "'\''") + $single
}

# Secrets must never remain on a broadly ACLed file. Build a fresh DACL-only
# FileSecurity and apply it via SetAccessControl instead of round-tripping
# Get-Acl into Set-Acl (which tries to write Owner/SACL on Windows PowerShell
# 5.1 and fails with SeSecurityPrivilege even in elevated shells).
function Protect-SecretFile([string]$Path) {
    try {
        $acl = New-Object -TypeName System.Security.AccessControl.FileSecurity
        $acl.SetAccessRuleProtection($true, $false)
        $rule = New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
            [Security.Principal.WindowsIdentity]::GetCurrent().User,
            [Security.AccessControl.FileSystemRights]::FullControl,
            [Security.AccessControl.AccessControlType]::Allow
        )
        $acl.SetAccessRule($rule)
        $fileInfo = Get-Item -LiteralPath $Path -Force
        $aclExt = 'System.IO.FileSystemAclExtensions' -as [type]
        if ($null -ne $aclExt) {
            $aclExt::SetAccessControl($fileInfo, $acl)
        } else {
            $fileInfo.SetAccessControl($acl)
        }
    } catch {
        throw "Could not restrict $Path to the current user; refusing to leave the secret unprotected. $($_.Exception.Message)"
    }
}

# Write ASCII env/key files through an ACL-protected temporary file. Changed
# files are backed up with the same current-user-only ACL; contents are never
# included in installer output.
function Write-ProtectedTextFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string[]]$Lines
    )
    $directory = Split-Path -Parent $Path
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
    $content = ($Lines -join [Environment]::NewLine) + [Environment]::NewLine
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $current = [IO.File]::ReadAllText($Path)
        if ($current -eq $content) {
            Protect-SecretFile $Path
            Write-Detail "unchanged protected file: $Path"
            return
        }
        $backup = "$Path.bak.$(Get-Date -Format 'yyyyMMdd-HHmmss')"
        Copy-Item -LiteralPath $Path -Destination $backup -Force
        Protect-SecretFile $backup
        Write-Detail "backed up $Path -> $backup (current-user ACL)"
    }

    $temporary = Join-Path $directory (".{0}.tmp.{1}" -f [IO.Path]::GetFileName($Path), [Guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($temporary, $content, [Text.Encoding]::ASCII)
        Protect-SecretFile $temporary
        Move-Item -LiteralPath $temporary -Destination $Path -Force
        Protect-SecretFile $Path
    } finally {
        if (Test-Path -LiteralPath $temporary) {
            Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Detail "wrote protected file: $Path"
}

function Write-MergedEnvFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][System.Collections.Specialized.OrderedDictionary]$Values
    )
    $lines = @(
        '# MoreHelm hub environment. Keep this file private (current-user ACL).',
        '# Secrets are reused, never rotated by re-running the installer.',
        '# Unmanaged OIDC/auth/deployment settings and comments are preserved.'
    )
    $seen = @{}
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $lines = @()
        foreach ($line in [IO.File]::ReadLines($Path)) {
            $match = [regex]::Match($line, '^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
            $key = $match.Groups[2].Value
            if ($match.Success -and $Values.Contains($key)) {
                if (-not $seen.ContainsKey($key)) {
                    $lines += "$key=$(ConvertTo-EnvValue ([string]$Values[$key]))"
                    $seen[$key] = $true
                }
            } else {
                $lines += $line
            }
        }
    }
    foreach ($key in $Values.Keys) {
        if (-not $seen.ContainsKey($key)) {
            $lines += "$key=$(ConvertTo-EnvValue ([string]$Values[$key]))"
        }
    }
    Write-ProtectedTextFile -Path $Path -Lines $lines
}

# ---------------------------------------------------------------------------
# Scheduled Tasks
# ---------------------------------------------------------------------------

function Get-TaskAccountName {
    try {
        $whoami = ((& whoami) | Out-String).Trim()
        if ($whoami) { return $whoami }
    } catch {
        # Fall through to the environment variables.
    }
    return ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME)
}

$script:StartupFallbacks = @{}

function Install-StartupFallback {
    param(
        [Parameter(Mandatory = $true)][string]$TaskName,
        [Parameter(Mandatory = $true)][string]$PowerShellExe,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )
    $startupDir = [Environment]::GetFolderPath('Startup')
    if (-not $startupDir) {
        throw "Could not resolve the current user's Startup folder for fallback autostart."
    }
    New-Item -ItemType Directory -Force -Path $startupDir | Out-Null
    $safeName = ($TaskName -replace '[\\/:*?"<>|]', '_')
    $vbsPath = Join-Path $startupDir ("{0}.vbs" -f $safeName)
    $cmd = ('"{0}" {1}' -f $PowerShellExe, $Arguments) -replace '[\r\n]', ' '
    $vbsCmd = $cmd.Replace('"', '""')
    $vbs = @(
        'Option Explicit',
        'Dim sh',
        'Set sh = CreateObject("WScript.Shell")',
        ('sh.Run "{0}", 0, False' -f $vbsCmd)
    )
    Set-Content -LiteralPath $vbsPath -Value ($vbs -join [Environment]::NewLine) -Encoding ASCII
    $script:StartupFallbacks[$TaskName] = @{
        Exe = $PowerShellExe
        Arguments = $Arguments
        WorkingDirectory = $WorkingDirectory
        VbsPath = $vbsPath
    }
    Write-Detail "registered per-user Startup launcher '$vbsPath' (no administrator rights required)"
}

# The command an elevated PowerShell runs to register a task. Values travel as
# base64 data, never as script text, and nothing is read from disk: a file in a
# user-writable folder could be swapped before the person approves the prompt.
function New-ElevatedTaskCommand([hashtable]$Values) {
    $data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($Values | ConvertTo-Json -Compress)))
    $body = @'
$ErrorActionPreference = 'Stop'
$v = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__DATA__')) | ConvertFrom-Json
$action = New-ScheduledTaskAction -Execute $v.Execute -Argument $v.Argument -WorkingDirectory $v.WorkingDirectory
$triggers = @((New-ScheduledTaskTrigger -AtLogOn -User $v.Account), (New-ScheduledTaskTrigger -AtStartup))
$principal = New-ScheduledTaskPrincipal -UserId $v.Account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden
Register-ScheduledTask -TaskName $v.TaskName -Description $v.Description -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
'@
    return $body.Replace('__DATA__', $data)
}

function Register-MoreHelmTask {
    param(
        [Parameter(Mandatory = $true)][string]$TaskName,
        [Parameter(Mandatory = $true)][string]$Description,
        [Parameter(Mandatory = $true)][string]$Role,
        [Parameter(Mandatory = $true)][string]$PowerShellExe,
        [Parameter(Mandatory = $true)][string]$LauncherScript,
        [Parameter(Mandatory = $true)][string]$RootPath,
        [Parameter(Mandatory = $true)][string]$Account,
        [int]$ServerPortArg = 8787,
        [int]$TerminalPortArg = 18080,
        [string]$TerminalBindArg = '127.0.0.1',
        [switch]$PlanOnly
    )

    $arguments = @(
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden',
        '-File', ('"{0}"' -f $LauncherScript),
        '-Role', $Role,
        '-Root', ('"{0}"' -f $RootPath),
        '-ServerPort', "$ServerPortArg",
        '-TerminalPort', "$TerminalPortArg",
        '-TerminalBind', "$TerminalBindArg"
    ) -join ' '

    $runDir = Join-Path $RootPath 'run'
    if (-not $PlanOnly) {
        New-Item -ItemType Directory -Force -Path $runDir | Out-Null
    }
    $vbsPath = Join-Path $runDir ("task-{0}.vbs" -f $Role)
    $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $wscriptArgs = ('//B //Nologo "{0}"' -f $vbsPath)

    if ($PlanOnly) {
        Write-Plan "register scheduled task '$TaskName' (start at logon, hidden via wscript, no elevation; falls back to per-user Startup folder if restricted)"
        Write-Plan "  action: $wscriptExe $wscriptArgs -> $PowerShellExe $arguments"
        Write-Plan "  trigger: at logon of $Account (interactive); unlimited runtime; restart 3 times at 1 min"
        return
    }

    # Wrap powershell.exe through wscript.exe (SW_HIDE = 0, wait = True) so
    # Windows 11 with Windows Terminal as the default console host does not open
    # a blank terminal window in the background while still propagating the exit
    # code to Task Scheduler for restart-on-failure.
    $cmd = ('"{0}" {1}' -f $PowerShellExe, $Arguments) -replace '[\r\n]', ' '
    $vbsCmd = $cmd.Replace('"', '""')
    $vbs = @(
        'Option Explicit',
        'Dim sh, rc',
        'Set sh = CreateObject("WScript.Shell")',
        ('rc = sh.Run("{0}", 0, True)' -f $vbsCmd),
        'WScript.Quit rc'
    )
    Set-Content -LiteralPath $vbsPath -Value ($vbs -join [Environment]::NewLine) -Encoding ASCII

    # Stop a running instance before replacing the definition so -Force never
    # fails on a task that is still executing.
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing -and $existing.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 1200
    }

    $action = New-ScheduledTaskAction -Execute $wscriptExe -Argument $wscriptArgs -WorkingDirectory $RootPath
    $triggers = @(New-ScheduledTaskTrigger -AtLogOn -User $Account)
    $isAdmin = $false
    try {
        $principalCheck = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
        $isAdmin = $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { }
    if ($isAdmin) {
        $triggers += (New-ScheduledTaskTrigger -AtStartup)
    }
    $principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -Hidden

    try {
        Register-ScheduledTask -TaskName $TaskName `
            -Description $Description `
            -Action $action `
            -Trigger $triggers `
            -Principal $principal `
            -Settings $settings `
            -Force `
            -ErrorAction Stop | Out-Null
        $script:StartupFallbacks.Remove($TaskName)
        Write-Detail "registered scheduled task '$TaskName'"
    } catch {
        $regErr = $_.Exception.Message
        $elevatedOk = $false
        if (-not $isAdmin -and -not $NonInteractive) {
            try {
                Write-Detail "Windows will ask for administrator permission to register scheduled task '$TaskName'."
                $command = New-ElevatedTaskCommand @{
                    TaskName = $TaskName; Description = $Description; Execute = $wscriptExe
                    Argument = $wscriptArgs; WorkingDirectory = $RootPath; Account = $Account
                }
                $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
                $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
                $elev = Start-Process -FilePath $windowsPowerShell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile', '-EncodedCommand', $encoded
                if ($elev -and $elev.ExitCode -eq 0) {
                    $elevatedOk = $true
                }
            } catch {
                $regErr = $_.Exception.Message
            }
        }
        if ($elevatedOk) {
            $script:StartupFallbacks.Remove($TaskName)
            Write-Detail "registered scheduled task '$TaskName' (elevated)"
        } else {
            Write-Warn "Task Scheduler could not register '$TaskName' ($regErr); falling back to per-user Startup folder."
            Install-StartupFallback -TaskName $TaskName -PowerShellExe $PowerShellExe -Arguments $arguments -WorkingDirectory $RootPath
        }
    }
}

# Stop a child process left behind when Task Scheduler terminated only the
# PowerShell wrapper: windows-task.ps1 records the child pid in <root>\run, and
# this falls back to the loopback listener if no pid file survived. Only
# processes whose image name is one of $ProcessNames are touched, so an
# unrelated service is never killed.
function Stop-OrphanedService {
    param(
        [string]$PidPath,
        [string[]]$ProcessNames,
        [int]$Port
    )
    $stoppedAny = $false

    if ($PidPath -and (Test-Path -LiteralPath $PidPath)) {
        $raw = ("$(Get-Content -LiteralPath $PidPath -TotalCount 1)").Trim()
        $childPid = 0
        if ([int]::TryParse($raw, [ref]$childPid) -and $childPid -gt 0) {
            $child = Get-Process -Id $childPid -ErrorAction SilentlyContinue
            if ($child -and ($ProcessNames -contains $child.ProcessName)) {
                Stop-Process -Id $childPid -Force -ErrorAction SilentlyContinue
                Write-Detail ("stopped orphaned {0} process (pid {1}) from a previous run" -f $child.ProcessName, $childPid)
                $stoppedAny = $true
            }
        }
        Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
    }

    if ($Port -gt 0) {
        try {
            $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
            foreach ($listener in $listeners) {
                $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
                $ours = $owner -and ($ProcessNames -contains $owner.ProcessName)
                # uv's open-terminal.exe starts python.exe, and python is what listens.
                if (-not $ours -and $owner -and ($ProcessNames -contains 'open-terminal') -and $owner.ProcessName -match '^python') {
                    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($owner.Id)" -ErrorAction SilentlyContinue
                    $ours = [bool]($process -and $process.CommandLine -match 'open-terminal')
                }
                if ($ours) {
                    Stop-Process -Id $owner.Id -Force -ErrorAction SilentlyContinue
                    Write-Detail ("stopped orphaned {0} (pid {1}) still listening on port {2}" -f $owner.ProcessName, $owner.Id, $Port)
                    $stoppedAny = $true
                }
            }
        } catch {
            # Get-NetTCPConnection is unavailable on very old builds; the pid
            # file above is the primary cleanup path.
        }
    }

    if ($stoppedAny) { Start-Sleep -Milliseconds 700 }
}

function Stop-TerminalSupervisor {
    param(
        [string]$PidPath
    )
    if (-not $PidPath) { return }
    $runDir = Split-Path -Parent $PidPath
    if (-not $runDir -or -not (Test-Path -LiteralPath $runDir -PathType Container)) { return }
    $stopSignalPath = Join-Path $runDir 'terminal.stop'
    $supervisorPidPath = Join-Path $runDir 'terminal.supervisor.pid'
    $supervisorPid = 0
    if (Test-Path -LiteralPath $supervisorPidPath -PathType Leaf) {
        $rawSup = ("$(Get-Content -LiteralPath $supervisorPidPath -TotalCount 1 -ErrorAction SilentlyContinue)").Trim()
        [void][int]::TryParse($rawSup, [ref]$supervisorPid)
    }
    try { Set-Content -LiteralPath $stopSignalPath -Value 'stop' -Encoding ASCII -ErrorAction SilentlyContinue } catch { }
    if ($supervisorPid -gt 0) {
        for ($i = 0; $i -lt 10; $i++) {
            $proc = Get-Process -Id $supervisorPid -ErrorAction SilentlyContinue
            if (-not $proc) { break }
            Start-Sleep -Milliseconds 400
        }
        $stillRunning = Get-Process -Id $supervisorPid -ErrorAction SilentlyContinue
        if ($stillRunning -and $stillRunning.ProcessName -match '^(?i)(powershell|pwsh)$') {
            Stop-Process -Id $supervisorPid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 400
        }
    } else {
        Start-Sleep -Milliseconds 1200
    }
    Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $supervisorPidPath -Force -ErrorAction SilentlyContinue
}

function Restart-MoreHelmTask {
    param(
        [Parameter(Mandatory = $true)][string]$TaskName,
        [string]$PidPath = '',
        [string[]]$ProcessNames = @(),
        [int]$Port = 0,
        [switch]$PlanOnly
    )
    if ($PlanOnly) {
        Write-Plan "stop any running instance of '$TaskName' and remove a stale child process, then start it again"
        return
    }
    if ($script:StartupFallbacks.ContainsKey($TaskName)) {
        if ($TaskName -eq $TerminalTaskName) {
            Stop-TerminalSupervisor -PidPath $PidPath
        }
        Stop-OrphanedService -PidPath $PidPath -ProcessNames $ProcessNames -Port $Port
        $fallback = $script:StartupFallbacks[$TaskName]
        $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
        if ($fallback.VbsPath -and (Test-Path -LiteralPath $wscriptExe)) {
            Start-Process -FilePath $wscriptExe -ArgumentList ('//B //Nologo "{0}"' -f $fallback.VbsPath) -WorkingDirectory $fallback.WorkingDirectory -WindowStyle Hidden
        } else {
            Start-Process -FilePath $fallback.Exe -ArgumentList $fallback.Arguments -WorkingDirectory $fallback.WorkingDirectory -WindowStyle Hidden
        }
        Write-Detail "started '$TaskName' in the background (Startup folder mode)"
        return
    }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "Scheduled task '$TaskName' was not registered." }

    if ($task.State -eq 'Running') {
        Write-Detail "stopping running task '$TaskName' to apply the update"
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            Start-Sleep -Milliseconds 500
            $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            if (-not $task -or $task.State -ne 'Running') { break }
        }
    }

    Stop-OrphanedService -PidPath $PidPath -ProcessNames $ProcessNames -Port $Port

    try {
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    } catch {
        throw "Could not start scheduled task '$TaskName': $($_.Exception.Message). " +
            "Start it manually with: Start-ScheduledTask -TaskName '$TaskName'"
    }
    Write-Detail "started scheduled task '$TaskName'"
}

# ---------------------------------------------------------------------------
# Verification helpers
# ---------------------------------------------------------------------------

function Wait-ForHttpOk([string]$Url, [int]$TimeoutSeconds) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) { return $true }
        } catch {
            # Not up yet; keep waiting.
        }
        Start-Sleep -Seconds 1
    }
    return $false
}

function Wait-ForTcp([string]$TargetHost, [int]$Port, [int]$TimeoutSeconds) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $client = New-Object System.Net.Sockets.TcpClient
        try {
            $connect = $client.BeginConnect($TargetHost, $Port, $null, $null)
            if ($connect.AsyncWaitHandle.WaitOne(500, $false)) {
                $client.EndConnect($connect)
                return $true
            }
        } catch {
            # Not listening yet; keep waiting.
        } finally {
            $client.Close()
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# HTTP status of an authenticated request; 0 when nothing answers.
function Get-TerminalKeyStatus([string]$Url, [string]$Key) {
    # Asked directly: a proxy's own 403 would read as a refused key.
    $proxy = [Net.WebRequest]::DefaultWebProxy
    [Net.WebRequest]::DefaultWebProxy = $null
    try {
        $response = Invoke-WebRequest -Uri "$Url/agents" -Headers @{ Authorization = "Bearer $Key" } -UseBasicParsing -TimeoutSec 20 -MaximumRedirection 0
        return [int]$response.StatusCode
    } catch {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        return 0
    } finally {
        [Net.WebRequest]::DefaultWebProxy = $proxy
    }
}

# 404: an Open Terminal too old to have the route cannot be asked.
function Test-TerminalKeyAccepted([int]$Status) {
    return (($Status -ge 200 -and $Status -lt 300) -or $Status -eq 404)
}

# Another Open Terminal (the desktop app starts one with its own key) would keep
# the port, and the new task could not start. Only Open Terminal is stopped.
function Clear-TerminalPort([string]$Url, [string]$Key, [string]$PidPath, [int]$Port) {
    $status = Get-TerminalKeyStatus $Url $Key
    if ($status -eq 0 -or (Test-TerminalKeyAccepted $status)) { return }
    Stop-OrphanedService -PidPath $PidPath -ProcessNames @('open-terminal') -Port $Port
    $status = Get-TerminalKeyStatus $Url $Key
    if ($status -ne 0 -and -not (Test-TerminalKeyAccepted $status)) {
        throw "Port $Port is used by another program. Stop it, or re-run with -TerminalPort <port>."
    }
}

# Throws unless the Open Terminal on the port accepts this install's key.
function Assert-TerminalKey([string]$Url, [string]$Key, [int]$TimeoutSeconds) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ($true) {
        $status = Get-TerminalKeyStatus $Url $Key
        if (Test-TerminalKeyAccepted $status) { return }
        if ($status -eq 401 -or $status -eq 403) {
            throw "The Open Terminal at $Url refuses this install's key, so another one holds the port. Stop it, then re-run the installer."
        }
        if ((Get-Date) -ge $deadline) { throw "Open Terminal did not answer at $Url (HTTP $status). Re-run the installer." }
        Start-Sleep -Seconds 1
    }
}

function Show-TaskFailure([string]$TaskName, [string]$LogPath) {
    try {
        $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction Stop
        Write-Warn "scheduled task '$TaskName' last result: $($info.LastTaskResult)"
    } catch {
        Write-Warn "scheduled task '$TaskName' state could not be read"
    }
    $errorLogPath = $LogPath -replace '\.log$', '.error.log'
    $launcherLogPath = $LogPath -replace '\.log$', '.launcher.log'
    Write-Warn "log: $LogPath"
    Write-Warn "stderr log: $errorLogPath"
    Write-Warn "launcher log: $launcherLogPath"
    Write-Warn "previous run: $LogPath.previous"
}

# ---------------------------------------------------------------------------
# Node sandbox validation and fail-closed launcher
# ---------------------------------------------------------------------------

function Find-ContainerRuntimeExe {
    $candidates = @()
    foreach ($tool in @('docker.exe', 'podman.exe')) {
        $fromPath = Get-CommandPath $tool
        if ($fromPath) { $candidates += $fromPath }
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe')
        $candidates += (Join-Path $env:ProgramFiles 'RedHat\Podman\podman.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function Test-ContainerDaemonReady {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [int]$TimeoutMs = 2000
    )
    if ([string]::IsNullOrWhiteSpace($Executable) -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) {
        return $false
    }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $Executable
        $psi.Arguments = 'info'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        if (-not $proc) { return $false }
        try {
            if ($proc.WaitForExit($TimeoutMs)) {
                return ($proc.ExitCode -eq 0)
            }
            try { $proc.Kill() } catch { }
            return $false
        } finally {
            $proc.Dispose()
        }
    } catch {
        return $false
    }
}

function Stop-StaleOpenTerminalContainer {
    $runtime = Find-ContainerRuntimeExe
    if (-not $runtime) { return }
    if (-not (Test-ContainerDaemonReady -Executable $runtime -TimeoutMs 2000)) { return }
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $runtime
        $psi.Arguments = 'rm -f morehelm-open-terminal'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        if ($proc) {
            try {
                if (-not $proc.WaitForExit(5000)) {
                    try { $proc.Kill() } catch { }
                }
            } finally {
                $proc.Dispose()
            }
        }
    } catch {
        # Best-effort stale container cleanup.
    }
}

function ConvertFrom-NtLinkTarget([string]$RawTarget) {
    if ([string]::IsNullOrWhiteSpace($RawTarget)) { return '' }
    $clean = $RawTarget.Trim()
    if ($clean.StartsWith('\??\')) {
        $clean = $clean.Substring(4)
    } elseif ($clean.StartsWith('\\?\')) {
        $clean = $clean.Substring(4)
    }
    if ($clean -match '^(?i)UNC[\\/]') {
        return ''
    }
    return $clean
}

function Assert-NotRootOrHomePath([string]$Candidate, [string]$Original) {
    $trimmed = $Candidate.TrimEnd('\', '/')
    if ($trimmed -match '^[A-Za-z]:$') {
        throw "Refusing to mount filesystem root '$Original' as -SandboxRoot; choose a dedicated project subdirectory."
    }
    $afterDrive = $trimmed.Substring(2).TrimStart('\', '/')
    $segments = @($afterDrive -split '[\\/]' | Where-Object { $_ -ne '' })
    if ($segments.Count -eq 0) {
        throw "Refusing to mount filesystem root '$Original' as -SandboxRoot; choose a dedicated project subdirectory."
    }
    if ($segments[0].Equals('Users', [System.StringComparison]::OrdinalIgnoreCase) -and $segments.Count -le 2) {
        throw "Refusing to mount bare home directory '$Original' as -SandboxRoot; choose a dedicated project subdirectory."
    }
    $normalized = $trimmed -replace '/', '\'
    foreach ($homeVar in @($env:USERPROFILE, $env:HOME)) {
        if ([string]::IsNullOrWhiteSpace($homeVar)) { continue }
        $normHome = ($homeVar.Trim().TrimEnd('\', '/')) -replace '/', '\'
        if ($normalized.Equals($normHome, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to mount home directory '$Original' as -SandboxRoot; choose a dedicated project subdirectory."
        }
    }
}

function Assert-ValidSandboxRoot {
    param(
        [string]$RawPath,
        [switch]$RequireExisting
    )
    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        throw '-SandboxRoot is required when -Sandbox is read-only or workspace (choose a dedicated project subdirectory, not C:\ or %USERPROFILE%).'
    }
    if ($RawPath -match '[\x00-\x1F\x7F]') {
        throw '-SandboxRoot must not contain control characters or newlines.'
    }
    $cleanInput = $RawPath
    if ($cleanInput.StartsWith('\\?\')) {
        $cleanInput = ConvertFrom-NtLinkTarget $cleanInput
    }
    if ($cleanInput -notmatch '^[A-Za-z]:[\\/]') {
        throw "-SandboxRoot must be an absolute Windows drive path (got '$RawPath'); relative, UNC, and '~' paths are rejected."
    }
    $rawSegments = @($cleanInput.Substring(2) -split '[\\/]' | Where-Object { $_ -ne '' })
    foreach ($seg in $rawSegments) {
        if ($seg -eq '..') {
            throw "-SandboxRoot must not contain '..' path traversal components."
        }
        if ($seg -eq '.') {
            throw "-SandboxRoot must be normalized without '.' path components."
        }
    }
    Assert-NotRootOrHomePath -Candidate $cleanInput -Original $RawPath

    $normalized = ($cleanInput.TrimEnd('\', '/')) -replace '/', '\'
    if (Test-Path -LiteralPath $normalized) {
        $item = Get-Item -LiteralPath $normalized -Force
        if (-not $item.PSIsContainer) {
            throw "-SandboxRoot '$RawPath' exists but is not a directory."
        }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $resolvedTarget = ConvertFrom-NtLinkTarget ((Resolve-Path -LiteralPath $normalized).Path)
            if ($resolvedTarget -notmatch '^[A-Za-z]:[\\/]') {
                throw "Refusing to follow reparse point target '$resolvedTarget' for -SandboxRoot '$RawPath'."
            }
            Assert-NotRootOrHomePath -Candidate $resolvedTarget -Original $RawPath
            $targets = @()
            if ($item.PSObject.Properties['Target'] -and $item.Target) {
                $targets += @($item.Target)
            }
            if ($item.PSObject.Properties['LinkTarget'] -and $item.LinkTarget) {
                $targets += @($item.LinkTarget)
            }
            foreach ($rawTarget in $targets) {
                $linkTarget = ConvertFrom-NtLinkTarget ([string]$rawTarget)
                if ([string]::IsNullOrWhiteSpace($linkTarget)) {
                    throw "Refusing to follow reparse point target '$rawTarget' for -SandboxRoot '$RawPath'."
                }
                if ($linkTarget -match '[\x00-\x1F\x7F]' -or $linkTarget -notmatch '^[A-Za-z]:[\\/]') {
                    throw "Refusing to follow reparse point target '$rawTarget' for -SandboxRoot '$RawPath'."
                }
                Assert-NotRootOrHomePath -Candidate $linkTarget -Original $RawPath
            }
        }
    } elseif ($RequireExisting) {
        throw "-SandboxRoot '$RawPath' does not exist; create the directory first or choose an existing project directory."
    }
    return $normalized
}

function Resolve-SandboxBackend {
    param(
        [string]$Mode,
        [string]$Backend,
        [string]$Network,
        [switch]$PlanOnly
    )
    if ($Network -eq 'allowlist') {
        throw "Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated)."
    }
    if ($Mode -eq 'none') {
        return ''
    }
    if ($Backend -eq 'os-native') {
        throw 'OS-native sandbox is not supported on Windows; select Container mode (Docker Desktop / WSL2) or switch this device to No Sandbox (-Sandbox none).'
    }
    $runtime = Find-ContainerRuntimeExe
    if (-not $runtime) {
        throw "Sandbox mode '$Mode' requires Docker Desktop (WSL2) or Podman on Windows, but neither was found. Install Docker Desktop (WSL2) for Container mode, or re-run with -Sandbox none for No Sandbox (required for live SolidWorks / Autodesk COM)."
    }
    if ($Network -eq 'none') {
        throw "Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use -SandboxNetwork full (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network 'none'."
    }
    if ($Network -ne 'full') {
        throw "Invalid -SandboxNetwork '$Network'; refusing to start unsandboxed."
    }
    if (-not $PlanOnly -and -not (Test-ContainerDaemonReady -Executable $runtime -TimeoutMs 2000)) {
        throw "Container runtime was found at '$runtime', but its daemon is not running (info probe failed). Start Docker Desktop (WSL2) or Podman and re-run, or pass -Sandbox none."
    }
    return $runtime
}

function Write-SandboxedTerminalLauncher {
    param(
        [Parameter(Mandatory = $true)][string]$Path
    )
    $lines = @(
        '#Requires -Version 5.1',
        '# Fail-closed container sandbox launcher for MoreHelm Open Terminal.',
        '# Generated by scripts\install\install.ps1. Re-run the installer to regenerate.',
        '[CmdletBinding()]',
        'param(',
        '    [string]$Role = ''terminal'',',
        '    [string]$Root = '''',',
        '    [int]$ServerPort = 8787,',
        '    [int]$TerminalPort = 18080,',
        '    [string]$TerminalBind = ''127.0.0.1''',
        ')',
        '$ErrorActionPreference = ''Stop''',
        'if ([string]::IsNullOrWhiteSpace($Root)) { $Root = Join-Path $env:USERPROFILE ''.morehelm'' }',
        '$Root = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($Root))',
        '$logDir = Join-Path $Root ''logs''',
        '$runDir = Join-Path $Root ''run''',
        'New-Item -ItemType Directory -Force -Path $logDir | Out-Null',
        'New-Item -ItemType Directory -Force -Path $runDir | Out-Null',
        '$logPath = Join-Path $logDir ''terminal.log''',
        '$errorLogPath = Join-Path $logDir ''terminal.error.log''',
        '$launcherLogPath = Join-Path $logDir ''terminal.launcher.log''',
        '$pidPath = Join-Path $runDir ''terminal.pid''',
        'function Invoke-BoundedLogRotation([string]$Path, [long]$MaxBytes = 10485760, [int]$MaxBackups = 3) {',
        '    if (-not (Test-Path -LiteralPath $Path)) { return $false }',
        '    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue',
        '    if ($null -eq $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }',
        '    if ($item.Length -le $MaxBytes) { return $false }',
        '    for ($idx = $MaxBackups; $idx -ge 1; $idx--) {',
        '        if (Test-Path -LiteralPath "$Path.$idx") {',
        '            $si = Get-Item -LiteralPath "$Path.$idx" -Force -ErrorAction SilentlyContinue',
        '            if ($null -ne $si -and ($si.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }',
        '        }',
        '    }',
        '    if (Test-Path -LiteralPath "$Path.$MaxBackups") { Remove-Item -LiteralPath "$Path.$MaxBackups" -Force -ErrorAction SilentlyContinue }',
        '    for ($idx = $MaxBackups - 1; $idx -ge 1; $idx--) {',
        '        if (Test-Path -LiteralPath "$Path.$idx") { Move-Item -LiteralPath "$Path.$idx" -Destination "$Path.$($idx + 1)" -Force -ErrorAction SilentlyContinue }',
        '    }',
        '    Move-Item -LiteralPath $Path -Destination "$Path.1" -Force -ErrorAction SilentlyContinue',
        '    return $true',
        '}',
        'function Write-SandboxLog([string]$Message) {',
        '    [void](Invoke-BoundedLogRotation $launcherLogPath)',
        '    $stamp = ("[{0}] {1}" -f (Get-Date).ToString(''yyyy-MM-dd HH:mm:ss''), $Message)',
        '    Add-Content -LiteralPath $launcherLogPath -Value $stamp -Encoding ASCII -ErrorAction SilentlyContinue',
        '}',
        'function ConvertTo-WinArg([string]$Arg) {',
        '    if ($Arg -eq '''') { return ''""'' }',
        '    if ($Arg -notmatch ''[\s"]'') { return $Arg }',
        '    return ''"'' + ($Arg -replace ''(\\*)"'', ''$1$1\"'' -replace ''(\\+)$'', ''$1$1'') + ''"''',
        '}',
        'if (-not (Invoke-BoundedLogRotation $logPath) -and (Test-Path -LiteralPath $logPath)) { Move-Item -LiteralPath $logPath -Destination "$logPath.previous" -Force -ErrorAction SilentlyContinue }',
        'if (-not (Invoke-BoundedLogRotation $errorLogPath) -and (Test-Path -LiteralPath $errorLogPath)) { Move-Item -LiteralPath $errorLogPath -Destination "$errorLogPath.previous" -Force -ErrorAction SilentlyContinue }',
        'try {',
        '    $keyPath = Join-Path $Root ''open-terminal.key''',
        '    if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) { throw "Missing Open Terminal API key at $keyPath." }',
        '    $apiKey = ("$(Get-Content -LiteralPath $keyPath -TotalCount 1)").Trim()',
        '    if ($apiKey.Length -lt 8) { throw "Invalid Open Terminal API key at $keyPath." }',
        '    $sandboxEnvPath = Join-Path $Root ''etc\sandbox.env''',
        '    if (-not (Test-Path -LiteralPath $sandboxEnvPath -PathType Leaf)) { throw "Missing sandbox configuration at $sandboxEnvPath; refusing to start unsandboxed." }',
        '    $cfg = @{}',
        '    foreach ($line in [IO.File]::ReadLines($sandboxEnvPath)) {',
        '        $m = [regex]::Match($line, ''^([A-Za-z_][A-Za-z0-9_]*)=(.*)$'')',
        '        if (-not $m.Success) { continue }',
        '        $v = $m.Groups[2].Value.Trim()',
        '        if ($v.Length -ge 2 -and $v.StartsWith("''") -and $v.EndsWith("''")) {',
        '            $v = $v.Substring(1, $v.Length - 2).Replace("''\''''", "''")',
        '        }',
        '        $cfg[$m.Groups[1].Value] = $v',
        '    }',
        '    $sbMode = [string]$cfg[''MOREHELM_SANDBOX_MODE'']',
        '    $sbBackend = [string]$cfg[''MOREHELM_SANDBOX_BACKEND'']',
        '    $sbNetwork = [string]$cfg[''MOREHELM_SANDBOX_NETWORK'']',
        '    $sbRoot = [string]$cfg[''MOREHELM_SANDBOX_ROOT'']',
        '    $sbRuntime = [string]$cfg[''MOREHELM_SANDBOX_RUNTIME'']',
        '    if ($sbMode -notin @(''read-only'', ''workspace'')) { throw "Invalid MOREHELM_SANDBOX_MODE ''$sbMode''; refusing to start unsandboxed." }',
        '    if ($sbBackend -eq ''os-native'') { throw ''OS-native sandbox is not supported on Windows; select Container mode (Docker Desktop / WSL2) or switch this device to No Sandbox.'' }',
        '    if ($sbNetwork -eq ''allowlist'') { throw "Network allowlist mode is not yet enforced; use ''none'' (macOS Seatbelt loopback-only) or ''full'' (filesystem-isolated)." }',
        '    if ($sbNetwork -eq ''none'') { throw "Container sandbox does not support network ''none'' (a container with --network=none cannot answer host health/hub requests); use network ''full'' (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network ''none''." }',
        '    if ($sbNetwork -ne ''full'') { throw "Invalid MOREHELM_SANDBOX_NETWORK ''$sbNetwork''; refusing to start unsandboxed." }',
        '    function ConvertFrom-RuntimeNtPrefix([string]$RawTarget) {',
        '        if ([string]::IsNullOrWhiteSpace($RawTarget)) { return '''' }',
        '        $c = $RawTarget.Trim()',
        '        if ($c.StartsWith(''\??\'')) { $c = $c.Substring(4) }',
        '        elseif ($c.StartsWith(''\\?\'')) { $c = $c.Substring(4) }',
        '        if ($c -match ''^(?i)UNC[\\/]'') { return '''' }',
        '        return $c',
        '    }',
        '    function Assert-RuntimeSandboxPathSafe([string]$Candidate, [string]$Original) {',
        '        $cleanCand = if ($Candidate.StartsWith(''\\?\'')) { ConvertFrom-RuntimeNtPrefix $Candidate } else { $Candidate }',
        '        if ([string]::IsNullOrWhiteSpace($cleanCand) -or ($cleanCand -match ''[\x00-\x1F\x7F]'') -or ($cleanCand -notmatch ''^[A-Za-z]:[\\/]'')) {',
        '            throw "Refusing to launch with unsafe MOREHELM_SANDBOX_ROOT ''$Original''."',
        '        }',
        '        $rawSegs = @($cleanCand.Substring(2) -split ''[\\/]'' | Where-Object { $_ -ne '''' })',
        '        if (($rawSegs -contains ''..'') -or ($rawSegs -contains ''.'')) {',
        '            throw "Refusing to launch with traversal or unnormalized MOREHELM_SANDBOX_ROOT ''$Original''."',
        '        }',
        '        $norm = ($cleanCand.TrimEnd(''\'', ''/'')) -replace ''/'', ''\''',
        '        if ($norm -match ''^[A-Za-z]:$'' -or $rawSegs.Count -eq 0) {',
        '            throw "Refusing to mount filesystem root ''$Original'' as sandbox workspace."',
        '        }',
        '        if ($rawSegs[0].Equals(''Users'', [System.StringComparison]::OrdinalIgnoreCase) -and $rawSegs.Count -le 2) {',
        '            throw "Refusing to mount bare home directory ''$Original'' as sandbox workspace."',
        '        }',
        '        foreach ($homeVar in @($env:USERPROFILE, $env:HOME)) {',
        '            if ([string]::IsNullOrWhiteSpace($homeVar)) { continue }',
        '            $normHome = ($homeVar.Trim().TrimEnd(''\'', ''/'')) -replace ''/'', ''\''',
        '            if ($norm.Equals($normHome, [System.StringComparison]::OrdinalIgnoreCase)) {',
        '                throw "Refusing to mount home directory ''$Original'' as sandbox workspace."',
        '            }',
        '        }',
        '        return $norm',
        '    }',
        '    $sbNorm = Assert-RuntimeSandboxPathSafe -Candidate $sbRoot -Original $sbRoot',
        '    if (-not (Test-Path -LiteralPath $sbNorm)) {',
        '        throw "MOREHELM_SANDBOX_ROOT ''$sbRoot'' does not exist; create the directory first."',
        '    }',
        '    $sbItem = Get-Item -LiteralPath $sbNorm -Force',
        '    if (-not $sbItem.PSIsContainer) { throw "MOREHELM_SANDBOX_ROOT ''$sbRoot'' is not a directory." }',
        '    if ($sbItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {',
        '        $resolvedTarget = ConvertFrom-RuntimeNtPrefix ((Resolve-Path -LiteralPath $sbNorm).Path)',
        '        [void](Assert-RuntimeSandboxPathSafe -Candidate $resolvedTarget -Original $sbRoot)',
        '        $rtTargets = @()',
        '        if ($sbItem.PSObject.Properties[''Target''] -and $sbItem.Target) { $rtTargets += @($sbItem.Target) }',
        '        if ($sbItem.PSObject.Properties[''LinkTarget''] -and $sbItem.LinkTarget) { $rtTargets += @($sbItem.LinkTarget) }',
        '        foreach ($rtRaw in $rtTargets) {',
        '            $rtClean = ConvertFrom-RuntimeNtPrefix ([string]$rtRaw)',
        '            if ([string]::IsNullOrWhiteSpace($rtClean)) { throw "Refusing to follow reparse point target for MOREHELM_SANDBOX_ROOT ''$sbRoot''." }',
        '            [void](Assert-RuntimeSandboxPathSafe -Candidate $rtClean -Original $sbRoot)',
        '        }',
        '    }',
        '    if ([string]::IsNullOrWhiteSpace($sbRuntime) -or -not (Test-Path -LiteralPath $sbRuntime -PathType Leaf)) {',
        '        $cmd = Get-Command docker.exe -ErrorAction SilentlyContinue',
        '        if (-not $cmd) { $cmd = Get-Command podman.exe -ErrorAction SilentlyContinue }',
        '        if ($cmd -and $cmd.Source) { $sbRuntime = $cmd.Source }',
        '    }',
        '    if ([string]::IsNullOrWhiteSpace($sbRuntime) -or -not (Test-Path -LiteralPath $sbRuntime -PathType Leaf)) {',
        '        throw ''Container runtime (Docker Desktop / Podman) not found; refusing to downgrade to unsandboxed open-terminal.''',
        '    }',
        '    $mountOpt = if ($sbMode -eq ''read-only'') { ''ro'' } else { ''rw'' }',
        '    $containerHost = ''0.0.0.0''',
        '    $publishHost = if ($TerminalBind.Contains('':'') -and -not $TerminalBind.StartsWith(''['')) { ''[{0}]'' -f $TerminalBind } else { $TerminalBind }',
        '    $env:OPEN_TERMINAL_API_KEY = $apiKey',
        '    $env:OPEN_TERMINAL_HOST = $containerHost',
        '    $env:OPEN_TERMINAL_PORT = "$TerminalPort"',
        '    $corsPath = Join-Path $Root ''open-terminal.cors-origins''',
        '    $hasCors = $false',
        '    if (Test-Path -LiteralPath $corsPath -PathType Leaf) {',
        '        $corsVal = ("$(Get-Content -LiteralPath $corsPath -TotalCount 1)").Trim()',
        '        if ($corsVal.Length -gt 0) { $env:OPEN_TERMINAL_CORS_ALLOWED_ORIGINS = $corsVal; $hasCors = $true }',
        '    }',
        '    $image = if (-not [string]::IsNullOrWhiteSpace($env:OPEN_TERMINAL_IMAGE)) { $env:OPEN_TERMINAL_IMAGE.Trim() } else { ''ghcr.io/open-webui/open-terminal:latest'' }',
        '    # Stop/remove any stale container from a previous run so restarts never leak orphans.',
        '    $prevPref = $ErrorActionPreference',
        '    $ErrorActionPreference = ''Continue''',
        '    try { & $sbRuntime rm -f morehelm-open-terminal 2>$null | Out-Null } finally { $ErrorActionPreference = $prevPref }',
        '    $dockerArgs = @(',
        '        ''run'', ''--rm'',',
        '        ''--name'', ''morehelm-open-terminal'',',
        '        ''--entrypoint'', ''open-terminal'',',
        '        ''--cap-drop=ALL'',',
        '        ''--security-opt=no-new-privileges'',',
        '        ''--read-only'',',
        '        ''--tmpfs'', ''/tmp:rw,noexec,nosuid,size=512m'',',
        '        ''--tmpfs'', ''/home/user:rw,nosuid,size=256m'',',
        '        ''--pids-limit'', ''256'',',
        '        ''--memory'', ''2g'',',
        '        ''-p'', ("{0}:{1}:{1}" -f $publishHost, $TerminalPort),',
        '        ''-v'', ("{0}:/workspace:{1}" -f $sbNorm, $mountOpt),',
        '        ''-w'', ''/workspace'',',
        '        ''-e'', ''HOME=/tmp'',',
        '        ''-e'', ''XDG_DATA_HOME=/tmp/.local/share'',',
        '        ''-e'', ''XDG_STATE_HOME=/tmp/.local/state'',',
        '        ''-e'', ''XDG_CACHE_HOME=/tmp/.cache'',',
        '        ''-e'', ''OPEN_TERMINAL_API_KEY'',',
        '        ''-e'', ''OPEN_TERMINAL_HOST'',',
        '        ''-e'', ''OPEN_TERMINAL_PORT''',
        '    )',
        '    if ($hasCors) { $dockerArgs += @(''-e'', ''OPEN_TERMINAL_CORS_ALLOWED_ORIGINS'') }',
        '    $dockerArgs += @($image, ''run'', ''--host'', $containerHost, ''--port'', "$TerminalPort")',
        '    $argLine = (@($dockerArgs | ForEach-Object { ConvertTo-WinArg ([string]$_) })) -join '' ''',
        '    Write-SandboxLog ("starting sandboxed container morehelm-open-terminal on {0}:{1} (mode={2})" -f $publishHost, $TerminalPort, $sbMode)',
        '    $proc = Start-Process -FilePath $sbRuntime -ArgumentList $argLine -WorkingDirectory $sbNorm -NoNewWindow -PassThru -RedirectStandardOutput $logPath -RedirectStandardError $errorLogPath',
        '    try { $null = $proc.Handle } catch { }',
        '    $tunnelProc = $null',
        '    $tunnelPidPath = Join-Path $runDir ''tunnel.pid''',
        '    $tunnelKeyFile = Join-Path $Root ''tunnel.key''',
        '    $tunnelEnvFile = Join-Path $Root ''etc\tunnel.env''',
        '    $tunnelRevokedFile = Join-Path $Root ''tunnel.revoked''',
        '    $tunnelClient = Join-Path $Root ''bin\node-tunnel.mjs''',
        '    $tunnelRevoked = $false',
        '    $tunnelFails = 0',
        '    $tunnelNextRestart = $null',
        '    $tunnelStartedAt = Get-Date',
        '    $startSandboxedTunnel = {',
        '        if (-not (Test-Path -LiteralPath $tunnelKeyFile -PathType Leaf)) { return $null }',
        '        if (-not (Test-Path -LiteralPath $tunnelEnvFile -PathType Leaf)) { return $null }',
        '        if (-not (Test-Path -LiteralPath $tunnelClient -PathType Leaf)) { return $null }',
        '        if (Test-Path -LiteralPath $tunnelRevokedFile -PathType Leaf) { $tunnelRevoked = $true; return $null }',
        '        $nodeExe = Join-Path $Root ''node\node.exe''',
        '        if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {',
        '            $nc = Get-Command node.exe -ErrorAction SilentlyContinue',
        '            if ($nc -and $nc.Source) { $nodeExe = $nc.Source } else { return $null }',
        '        }',
        '        $env:MOREHELM_TUNNEL_ENV_FILE = $tunnelEnvFile',
        '        $env:MOREHELM_TUNNEL_KEY_FILE = $tunnelKeyFile',
        '        $env:MOREHELM_TUNNEL_REVOKED_FILE = $tunnelRevokedFile',
        '        $env:MOREHELM_OPEN_TERMINAL_KEY_FILE = $keyPath',
        '        $env:MOREHELM_OPEN_TERMINAL_PORT = "$TerminalPort"',
        '        $tOut = Join-Path $logDir ''tunnel.log''',
        '        $tErr = Join-Path $logDir ''tunnel.error.log''',
        '        if (-not (Invoke-BoundedLogRotation $tOut) -and (Test-Path -LiteralPath $tOut)) { Move-Item -LiteralPath $tOut -Destination "$tOut.previous" -Force -ErrorAction SilentlyContinue }',
        '        if (-not (Invoke-BoundedLogRotation $tErr) -and (Test-Path -LiteralPath $tErr)) { Move-Item -LiteralPath $tErr -Destination "$tErr.previous" -Force -ErrorAction SilentlyContinue }',
        '        try {',
        '            $tp = Start-Process -FilePath $nodeExe -ArgumentList (ConvertTo-WinArg $tunnelClient) -WorkingDirectory $Root -NoNewWindow -PassThru -RedirectStandardOutput $tOut -RedirectStandardError $tErr',
        '            try { $null = $tp.Handle } catch { }',
        '            Set-Content -LiteralPath $tunnelPidPath -Value "$($tp.Id)" -Encoding ASCII',
        '            return $tp',
        '        } catch {',
        '            Write-SandboxLog ("outbound tunnel launch failed: {0}" -f $_.Exception.Message)',
        '            return $null',
        '        }',
        '    }',
        '    try {',
        '        Set-Content -LiteralPath $pidPath -Value "$($proc.Id)" -Encoding ASCII',
        '        $tunnelProc = & $startSandboxedTunnel',
        '        $tunnelStartedAt = Get-Date',
        '        while (-not $proc.WaitForExit(1000)) {',
        '            if ($tunnelRevoked) { continue }',
        '            if ($null -ne $tunnelProc -and $tunnelProc.HasExited) {',
        '                $tCode = $tunnelProc.ExitCode',
        '                if ($null -eq $tCode) { $tCode = 1 }',
        '                Remove-Item -LiteralPath $tunnelPidPath -Force -ErrorAction SilentlyContinue',
        '                $tunnelProc = $null',
        '                if (Test-Path -LiteralPath $tunnelRevokedFile -PathType Leaf) {',
        '                    $tunnelRevoked = $true',
        '                    Write-SandboxLog ''outbound tunnel permanently revoked (tunnel.revoked present)''',
        '                } else {',
        '                    if (((Get-Date) - $tunnelStartedAt).TotalSeconds -ge 60) { $tunnelFails = 1 } else { $tunnelFails++ }',
        '                    $tDelay = [Math]::Min(30, [int]([Math]::Pow(2, [Math]::Min(5, $tunnelFails))))',
        '                    $tunnelNextRestart = (Get-Date).AddSeconds($tDelay)',
        '                    Write-SandboxLog ("outbound tunnel exited with code {0}; restarting in {1}s" -f $tCode, $tDelay)',
        '                }',
        '            } elseif ($null -eq $tunnelProc -and $null -ne $tunnelNextRestart -and (Get-Date) -ge $tunnelNextRestart) {',
        '                $tunnelProc = & $startSandboxedTunnel',
        '                if ($null -ne $tunnelProc) {',
        '                    $tunnelStartedAt = Get-Date',
        '                    $tunnelNextRestart = $null',
        '                } else {',
        '                    $tunnelFails++',
        '                    $tDelay = [Math]::Min(30, [int]([Math]::Pow(2, [Math]::Min(5, $tunnelFails))))',
        '                    $tunnelNextRestart = (Get-Date).AddSeconds($tDelay)',
        '                }',
        '            }',
        '        }',
        '        $exitCode = $proc.ExitCode',
        '        if ($null -eq $exitCode) { $exitCode = 0 }',
        '        Write-SandboxLog ("container exited with code {0}" -f $exitCode)',
        '        exit ([int]$exitCode)',
        '    } finally {',
        '        if ($null -ne $tunnelProc -and -not $tunnelProc.HasExited) {',
        '            try { & taskkill.exe /PID $tunnelProc.Id /T /F 2>$null | Out-Null } catch { }',
        '        }',
        '        Remove-Item -LiteralPath $tunnelPidPath -Force -ErrorAction SilentlyContinue',
        '        Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue',
        '    }',
        '} catch {',
        '    Write-SandboxLog ("ERROR: {0}" -f $_.Exception.Message)',
        '    Add-Content -LiteralPath $logPath -Value ("ERROR: {0}" -f $_.Exception.Message) -Encoding ASCII -ErrorAction SilentlyContinue',
        '    throw',
        '}'
    )
    Write-ProtectedTextFile -Path $Path -Lines $lines
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

function Resolve-MoreHelmAppDir([string]$BaseDir) {
    if (Test-Path -LiteralPath (Join-Path $BaseDir 'apps\server\package.json')) {
        return $BaseDir
    }
    $legacy = Join-Path $BaseDir 'morehelm'
    if (Test-Path -LiteralPath (Join-Path $legacy 'apps\server\package.json')) {
        return $legacy
    }
    return $BaseDir
}

function Invoke-Install {
    $modeKey = $Mode.ToLowerInvariant()
    $isHub = ($modeKey -eq 'hub')

    if ([Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
        throw 'This installer targets Windows; run it in Windows PowerShell 5.1 or PowerShell 7 on Windows.'
    }

    $sandboxMode = $Sandbox.ToLowerInvariant()
    $sandboxBackendKey = $SandboxBackend.ToLowerInvariant()
    $sandboxNetworkKey = $SandboxNetwork.ToLowerInvariant()
    $resolvedSandboxRoot = ''
    $sandboxRuntimeExe = ''
    if ($sandboxMode -ne 'none') {
        $resolvedSandboxRoot = Assert-ValidSandboxRoot -RawPath $SandboxRoot -RequireExisting:(-not $DryRun)
        $sandboxRuntimeExe = Resolve-SandboxBackend -Mode $sandboxMode -Backend $sandboxBackendKey -Network $sandboxNetworkKey -PlanOnly:$DryRun
    } else {
        if ($sandboxNetworkKey -eq 'allowlist') {
            throw "Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated)."
        }
        if (-not [string]::IsNullOrWhiteSpace($SandboxRoot)) {
            $resolvedSandboxRoot = Assert-ValidSandboxRoot -RawPath $SandboxRoot
        }
    }

    $root = $InstallRoot
    if ([string]::IsNullOrWhiteSpace($root)) {
        $root = Join-Path $env:USERPROFILE '.morehelm'
    }
    $root = [Environment]::ExpandEnvironmentVariables($root)
    if (-not [IO.Path]::IsPathRooted($root)) {
        $root = Join-Path (Get-Location).Path $root
    }
    $root = [IO.Path]::GetFullPath($root)

    # A second install beside the old one would fight it for the same ports.
    $oldRoot = Join-Path $env:USERPROFILE '.overseeker'
    if ((Test-Path -LiteralPath (Join-Path $oldRoot 'src')) -and -not (Test-Path -LiteralPath $root)) {
        throw "This computer still has Overseeker, the earlier name of MoreHelm, in $oldRoot. Follow docs/renamed-from-overseeker.md first, so nothing is lost."
    }

    $sourceDir = Join-Path $root 'src'
    # Primary layout is flattened (<root>\src); tolerate legacy src\morehelm.
    $appDir = Resolve-MoreHelmAppDir $sourceDir
    $localSource = $false
    if (-not [string]::IsNullOrWhiteSpace($Source)) {
        $localSource = $true
        $localPath = [Environment]::ExpandEnvironmentVariables($Source)
        if (-not [IO.Path]::IsPathRooted($localPath)) {
            $localPath = Join-Path (Get-Location).Path $localPath
        }
        $localPath = [IO.Path]::GetFullPath($localPath)
        if (Test-Path -LiteralPath (Join-Path $localPath 'apps\server\package.json')) {
            $sourceDir = $localPath
            $appDir = $localPath
        } elseif (Test-Path -LiteralPath (Join-Path $localPath 'morehelm\apps\server\package.json')) {
            $sourceDir = $localPath
            $appDir = Join-Path $localPath 'morehelm'
        } else {
            throw "-Source is not a MoreHelm checkout (expected apps\server\package.json or legacy morehelm\apps\server\package.json under $localPath)."
        }
    }
    $launcherScript = Join-Path $appDir 'scripts\install\windows-task.ps1'
    $logDir = Join-Path $root 'logs'
    $dataDir = Join-Path $root 'data'
    $keyPath = Join-Path $root 'open-terminal.key'
    $etcDir = Join-Path $root 'etc'
    $hubEnvPath = Join-Path $etcDir 'hub.env'
    $hubEnvExistedAtStart = Test-Path -LiteralPath $hubEnvPath -PathType Leaf
    $hubDataExistedAtStart = Test-Path -LiteralPath $dataDir -PathType Container
    $existingHubEnv = @{}
    if ($isHub -and $hubEnvExistedAtStart) {
        $existingHubEnv = Read-EnvFile $hubEnvPath
    }

    # PUBLIC_URL is deployment configuration, never a Scheduled Task argument.
    # An explicit parameter wins, then the conventional environment override,
    # then the value persisted by an earlier run, then loopback.
    $configuredPublicUrl = $PublicUrl
    if ([string]::IsNullOrWhiteSpace($configuredPublicUrl) -and -not [string]::IsNullOrWhiteSpace($env:MOREHELM_PUBLIC_URL)) {
        $configuredPublicUrl = $env:MOREHELM_PUBLIC_URL
    }
    if ([string]::IsNullOrWhiteSpace($configuredPublicUrl) -and $existingHubEnv.ContainsKey('PUBLIC_URL')) {
        $configuredPublicUrl = [string]$existingHubEnv['PUBLIC_URL']
    }
    $localServerUrl = "http://127.0.0.1:$ServerPort"
    if ([string]::IsNullOrWhiteSpace($configuredPublicUrl)) {
        $serverUrl = $localServerUrl
    } else {
        $serverUrl = $configuredPublicUrl.Trim().TrimEnd('/')
        try {
            $parsedPublicUrl = [Uri]$serverUrl
        } catch {
            throw '-PublicUrl must be an absolute HTTP(S) origin.'
        }
        if (-not $parsedPublicUrl.IsAbsoluteUri -or $parsedPublicUrl.Scheme -notin @('http', 'https')) {
            throw '-PublicUrl must be an absolute HTTP(S) origin.'
        }
    }

    # -JoinFile: hub address, enrollment key and optional Cloudflare Access token
    # from a file. It decides which hub controls this computer, so check and ask.
    $claimField = 'code'
    if (-not [string]::IsNullOrWhiteSpace($JoinFile)) {
        if ($isHub) { throw '-JoinFile only applies to -Mode node.' }
        if ($PairCode) { throw 'Use either -JoinFile or -PairCode, not both.' }
        try { $join = Get-Content -LiteralPath $JoinFile -Raw | ConvertFrom-Json } catch { throw "Could not read the join file: $JoinFile" }
        if ($join.version -ne 1) { throw 'This is not a MoreHelm join file (version 1).' }
        $joinKey = [string]$join.enrollmentKey
        $joinHub = ([string]$join.hubUrl).TrimEnd('/')
        if ($joinKey -cnotmatch '^mhe_[A-Za-z0-9_-]{43}$') { throw 'The join file has no valid enrollment key.' }
        if ($joinHub -notmatch '^https?://(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:[0-9]+)?$') { throw 'The join file has no valid hub address.' }
        if ($joinHub -match '^http://' -and $joinHub -notmatch '^http://(localhost|127\.0\.0\.1|\[::1\]|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|[A-Za-z0-9.-]+\.ts\.net)(:[0-9]+)?$') {
            throw 'The join file''s hub must use https:// (plain http is only for this computer or a Tailscale address).'
        }
        if ($Hub -and $Hub.TrimEnd('/') -ne $joinHub) { throw '-Hub differs from the hub in the join file.' }
        if ($join.cfAccessClientId -and $join.cfAccessClientSecret) {
            $env:CF_ACCESS_CLIENT_ID = [string]$join.cfAccessClientId
            $env:CF_ACCESS_CLIENT_SECRET = [string]$join.cfAccessClientSecret
        }
        if (-not $DryRun -and -not $NonInteractive) {
            if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) {
                throw "Cannot ask for confirmation here. Check that $joinHub is your hub, then add -NonInteractive."
            }
            $answer = Read-Host "Join this computer to $joinHub? Whoever runs that hub can run commands here. [y/N]"
            if ($answer -notmatch '^(y|yes)$') { throw 'Not joining.' }
        }
        $script:Hub = $joinHub
        $script:PairCode = $joinKey
        $claimField = 'enrollmentKey'
    }

    # Resolve node transport (auto | tunnel | direct).
    # The token only comes from the environment: other processes can read command-line arguments.
    # -TunnelToken stays declared so that using it gets this message, not a binding error.
    if (-not [string]::IsNullOrWhiteSpace($TunnelToken)) {
        throw '-TunnelToken is not accepted: other programs on this computer can read command-line arguments. Set the MOREHELM_TUNNEL_TOKEN environment variable instead.'
    }
    if (-not [string]::IsNullOrWhiteSpace($env:MOREHELM_TUNNEL_TOKEN)) {
        $TunnelToken = $env:MOREHELM_TUNNEL_TOKEN.Trim()
    }
    $hasMigrationFlags = (-not [string]::IsNullOrWhiteSpace($DeviceId)) -or (-not [string]::IsNullOrWhiteSpace($TunnelToken))
    if ($hasMigrationFlags) {
        if ($isHub) { throw '-DeviceId and MOREHELM_TUNNEL_TOKEN only apply to -Mode node.' }
        if ([string]::IsNullOrWhiteSpace($DeviceId) -or [string]::IsNullOrWhiteSpace($TunnelToken) -or [string]::IsNullOrWhiteSpace($Hub)) {
            throw '-DeviceId and MOREHELM_TUNNEL_TOKEN must be supplied together with -Hub <hub base URL>.'
        }
    }
    $cfAccessClientId = if ($env:CF_ACCESS_CLIENT_ID) { $env:CF_ACCESS_CLIENT_ID.Trim() } else { '' }
    $cfAccessClientSecret = if ($env:CF_ACCESS_CLIENT_SECRET) { $env:CF_ACCESS_CLIENT_SECRET.Trim() } else { '' }
    $cfAccessHeaders = @{}
    if ($cfAccessClientId -and $cfAccessClientSecret) {
        $cfAccessHeaders['CF-Access-Client-Id'] = $cfAccessClientId
        $cfAccessHeaders['CF-Access-Client-Secret'] = $cfAccessClientSecret
    }

    $detectedTailnetIp = if (-not $isHub) { Find-TailscaleIpv4 } else { $null }
    $hubScheme = ''
    $hubIsTailnet = $false
    if (-not [string]::IsNullOrWhiteSpace($Hub)) {
        try {
            $hubUri = [Uri]$Hub.Trim()
            $hubScheme = $hubUri.Scheme.ToLowerInvariant()
            $hubHost = $hubUri.Host.ToLowerInvariant()
            $hubIsTailnet = ($hubHost -like '*.ts.net') -or (Test-TailnetAddress $hubHost) -or $hubUri.IsLoopback
        } catch { }
    }
    $effectiveTransport = 'direct'
    if (-not $isHub) {
        if ($hasMigrationFlags -or $Transport -eq 'tunnel') {
            $effectiveTransport = 'tunnel'
        } elseif ($Transport -eq 'direct') {
            $effectiveTransport = 'direct'
        } elseif ($hubScheme -eq 'https' -and ((-not $hubIsTailnet) -or (-not $detectedTailnetIp))) {
            $effectiveTransport = 'tunnel'
        } elseif ($Transport -eq 'auto' -and (Test-Path -LiteralPath (Join-Path $root 'tunnel.key') -PathType Leaf)) {
            $effectiveTransport = 'tunnel'
        }
    }
    $isTunnelNode = (-not $isHub) -and ($effectiveTransport -eq 'tunnel')
    if ($isTunnelNode -and $hubScheme -eq 'http' -and (-not $hubIsTailnet) -and ($env:MOREHELM_ALLOW_INSECURE_TUNNEL_WS -ne '1')) {
        throw '-Transport tunnel requires an https:// hub URL (e.g. Cloudflare Tunnel) or a loopback/Tailscale hub; pass -Transport direct for plain HTTP LAN.'
    }

    # A direct node's Open Terminal must be reachable by the hub (Tailscale IPv4);
    # a tunneled node stays strictly on 127.0.0.1 with zero inbound firewall rules.
    $terminalBindHost = $TerminalBind.Trim()
    if ([string]::IsNullOrWhiteSpace($terminalBindHost)) {
        $terminalBindHost = '127.0.0.1'
        if (-not $isHub -and -not $isTunnelNode) {
            if ($detectedTailnetIp) { $terminalBindHost = $detectedTailnetIp }
            if ($terminalBindHost -eq '127.0.0.1') {
                Write-Warn 'Tailscale IPv4 not found; Open Terminal stays on 127.0.0.1 and the hub will not reach it. Install Tailscale or pass -TerminalBind <tailnet-ip>.'
            } else {
                Write-Detail "node mode: binding Open Terminal to the Tailscale address $terminalBindHost"
            }
        } elseif ($isTunnelNode) {
            Write-Detail 'node mode (tunnel): binding Open Terminal strictly to 127.0.0.1 (zero inbound firewall rules)'
        }
    }
    $terminalUrlHost = if ($terminalBindHost -in @('0.0.0.0', '::', '*')) {
        '127.0.0.1'
    } elseif ($terminalBindHost.Contains(':') -and -not $terminalBindHost.StartsWith('[')) {
        "[{0}]" -f $terminalBindHost
    } else {
        $terminalBindHost
    }
    $terminalUrl = "http://$($terminalUrlHost):$TerminalPort"

    # D-11: Open Terminal's own CORS default allows ANY origin (with
    # credentials). No supported MoreHelm flow calls Open Terminal
    # cross-origin from a browser - the hub proxies device APIs - so the
    # installer restricts it to the hub origin only. An explicit
    # -OpenTerminalCorsOrigins (or the MOREHELM_OT_CORS_ORIGINS
    # environment variable) overrides the default; in node mode the
    # pairing hub (-Hub) is the default. The launcher
    # (windows-task.ps1) reads the value from open-terminal.cors-origins
    # next to the API key file and exports it to Open Terminal.
    $otCorsOrigins = $OpenTerminalCorsOrigins
    if ([string]::IsNullOrWhiteSpace($otCorsOrigins) -and -not [string]::IsNullOrWhiteSpace($env:MOREHELM_OT_CORS_ORIGINS)) {
        $otCorsOrigins = $env:MOREHELM_OT_CORS_ORIGINS
    }
    if ([string]::IsNullOrWhiteSpace($otCorsOrigins)) {
        if (-not $isHub -and -not [string]::IsNullOrWhiteSpace($Hub)) {
            $otCorsOrigins = $Hub.Trim().TrimEnd('/')
        } else {
            $otCorsOrigins = $serverUrl
        }
    }
    $otCorsPath = Join-Path $root 'open-terminal.cors-origins'

    Write-Host ''
    Write-Host 'MoreHelm Windows installer' -ForegroundColor White
    Write-Detail "mode:      $modeKey (hub = server + Open Terminal, node = Open Terminal only)"
    Write-Detail "sandbox:   $sandboxMode (backend: $sandboxBackendKey, network: $sandboxNetworkKey)"
    if ($resolvedSandboxRoot) { Write-Detail "sandbox root: $resolvedSandboxRoot" }
    Write-Detail "state dir: $root"
    Write-Detail "source:    $sourceDir"
    Write-Detail "app:       $appDir"
    if ($DryRun) {
        Write-Host '    dry run:  yes - no changes will be made' -ForegroundColor Yellow
    }

    # Read-only task check before prerequisite planning so -AcceptAll knows
    # whether an existing hub task on this machine requires Node.js.
    $serverTaskExists = $false
    $serverTaskWasRunning = $false
    $terminalTaskWasRunning = $false
    $existingServerTask = Get-ScheduledTask -TaskName $ServerTaskName -ErrorAction SilentlyContinue
    if ($existingServerTask) {
        $serverTaskExists = $true
        if ($existingServerTask.State -eq 'Running') { $serverTaskWasRunning = $true }
    }
    $existingTerminalTask = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
    if ($existingTerminalTask -and $existingTerminalTask.State -eq 'Running') { $terminalTaskWasRunning = $true }

    # ------------------------------------------------------------------
    # 0. Single upfront administrator prerequisite batch (-AcceptAll).
    #    Installs only machine-wide items that are actually missing (Git,
    #    Node.js via winget when preferred, and the Tailscale firewall rule)
    #    in ONE UAC prompt so everything below stays unelevated under the
    #    invoking user's account and profile.
    # ------------------------------------------------------------------
    $adminBatch = [pscustomobject]@{
        Attempted = $false
        Declined = $false
        Succeeded = $true
        AttemptedStepIds = @()
        Steps = @()
    }
    if ($AcceptAll) {
        Write-Step 'Checking administrator prerequisites (-AcceptAll)'
        $adminBatch = Invoke-AdminPrerequisites `
            -RootPath $root `
            -IsHub $isHub `
            -LocalSource $localSource `
            -ServerTaskExists $serverTaskExists `
            -SandboxMode $sandboxMode `
            -NodePreference $NodeInstall `
            -TerminalBindHost $terminalBindHost `
            -TerminalPort $TerminalPort `
            -HubUrl $Hub `
            -SkipFirewall $isTunnelNode `
            -NeedsNode $isTunnelNode `
            -CanPrompt ([Environment]::UserInteractive) `
            -PlanOnly:$DryRun
    }
    $gitAttemptedUpfront = $adminBatch.Attempted -and ($adminBatch.AttemptedStepIds -contains 'git')
    $nodeAttemptedUpfront = $adminBatch.Attempted -and ($adminBatch.AttemptedStepIds -contains 'node')

    # ------------------------------------------------------------------
    # 1. Prerequisites: git, unless -Source points at a checkout the user
    #    cloned themselves.
    # ------------------------------------------------------------------
    Write-Step 'Checking git'
    $git = Find-GitExe
    if ($localSource) {
        Write-Detail "local source: $sourceDir (skipping git clone/fetch)"
    } elseif (-not $git -and $DryRun) {
        if ($AcceptAll) {
            Write-Plan 'git will be installed in the upfront administrator batch above (winget install --id Git.Git --scope machine)'
        } else {
            Write-Plan 'winget install --id Git.Git (git not found)'
        }
    } else {
        if (-not $git -and -not $gitAttemptedUpfront) { $git = Install-Git }
        if (-not $git) {
            if ($adminBatch.Declined) {
                throw 'Administrator permission was cancelled and git is not installed. Install Git from https://git-scm.com/download/win, then run this installer again.'
            }
            throw 'git could not be installed. Install it from https://git-scm.com/download/win, then run this installer again.'
        }
        Write-Detail "git: $git"
    }

    # ------------------------------------------------------------------
    # 2. Stop the tasks this installer manages. Windows locks loaded
    #    executables and native modules, so an update must stop the node
    #    server before replacing Node or node_modules; both tasks are
    #    restarted at the end. Anything the installer did not start is left
    #    alone (only the two named tasks are touched).
    # ------------------------------------------------------------------
    Write-Step 'Stopping running MoreHelm tasks (if any)'

    if ($DryRun) {
        Write-Plan "stop '$ServerTaskName' and '$TerminalTaskName' if they are running and clean up child processes"
        if (-not $isHub -and $serverTaskExists) {
            Write-Plan "if the existing '$ServerTaskName' task was running, restart it after the update"
        }
    } else {
        if ($serverTaskWasRunning) {
            Write-Detail "stopping '$ServerTaskName'"
            Stop-ScheduledTask -TaskName $ServerTaskName -ErrorAction SilentlyContinue
        }
        if ($terminalTaskWasRunning) {
            Write-Detail "stopping '$TerminalTaskName'"
            Stop-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
        }
        Stop-OrphanedService -PidPath (Join-Path $root 'run\server.pid') -ProcessNames @('node') -Port $ServerPort
        Stop-OrphanedService -PidPath (Join-Path $root 'run\tunnel.pid') -ProcessNames @('node') -Port 0
        Stop-OrphanedService -PidPath (Join-Path $root 'run\terminal.pid') -ProcessNames @('open-terminal', 'docker', 'podman') -Port $TerminalPort
        Stop-StaleOpenTerminalContainer
    }

    # ------------------------------------------------------------------
    # 3. Clone or update the source checkout.
    # ------------------------------------------------------------------
    Write-Step "Synchronizing source in $sourceDir"
    if ($localSource) {
        if (-not $DryRun -and -not (Test-Path -LiteralPath (Join-Path $appDir 'package-lock.json'))) {
            throw "package-lock.json is missing from $appDir; -Source must point at a complete checkout."
        }
        Write-Detail "using local source checkout: $appDir"
        if (-not $DryRun -and $git) {
            $revision = (Invoke-NativeCapture $git @('-C', $appDir, 'rev-parse', '--short', 'HEAD')).Trim()
            if ($revision) { Write-Detail "source revision: $revision" }
        }
    } else {
    $repoUrl = "https://github.com/$Repo.git"
    $isCheckout = Test-Path -LiteralPath (Join-Path $sourceDir '.git')
    if ($DryRun) {
        if ($isCheckout) {
            Write-Plan ("git -C `"{0}`" checkout {1}" -f $sourceDir, $Ref)
            Write-Plan ('git -C "' + $sourceDir + '" fetch --prune origin +refs/heads/' + $Ref + ':refs/remotes/origin/' + $Ref)
            Write-Plan ("git -C `"{0}`" merge --ff-only origin/{1}" -f $sourceDir, $Ref)
        } else {
            Write-Plan ("git clone --branch {0} {1} `"{2}`"" -f $Ref, $repoUrl, $sourceDir)
        }
    } elseif ($isCheckout) {
        Invoke-NativeCommand $git @('-C', $sourceDir, 'checkout', $Ref)
        Assert-LastExit "git checkout $Ref" "Branch '$Ref' is not available in $sourceDir; pass -Ref <branch>."
        $refspec = "+refs/heads/{0}:refs/remotes/origin/{0}" -f $Ref
        Invoke-NativeCommand $git @('-C', $sourceDir, 'fetch', '--prune', 'origin', $refspec)
        Assert-LastExit 'git fetch' "The checkout in $sourceDir could not be fetched; check network access and git credentials."
        Invoke-NativeCommand $git @('-C', $sourceDir, 'merge', '--ff-only', "origin/$Ref")
        Assert-LastExit 'git merge --ff-only' "Could not fast-forward $sourceDir; commit or stash local changes there (or delete it) and re-run."
    } else {
        if (Test-Path -LiteralPath $sourceDir) {
            throw "The source directory $sourceDir exists but is not a git checkout. Move it away or delete it, then re-run the installer."
        }
        New-Item -ItemType Directory -Force -Path $root | Out-Null
        Invoke-NativeCommand $git @('clone', '--branch', $Ref, $repoUrl, $sourceDir)
        Assert-LastExit 'git clone' "Check network access and that $repoUrl (branch $Ref) is reachable."
    }

    if (-not $DryRun) {
        $appDir = Resolve-MoreHelmAppDir $sourceDir
        $launcherScript = Join-Path $appDir 'scripts\install\windows-task.ps1'
        $revision = (Invoke-NativeCapture $git @('-C', $sourceDir, 'rev-parse', '--short', 'HEAD')).Trim()
        if ($revision) { Write-Detail "source revision: $revision (ref $Ref)" }
    }
    }

    # ------------------------------------------------------------------
    # 4 & 5. Node.js 24.9+, npm ci, and web build (hub machines only).
    # Pure device nodes only run Open Terminal via PowerShell + uv, so
    # skipping Node and npm ci avoids unnecessary build tools and saves
    # minutes on non-admin workstations.
    # ------------------------------------------------------------------
    $node = $null
    if ($isHub -or $serverTaskExists -or $isTunnelNode) {
        Write-Step 'Ensuring Node.js 24.9 or newer'
        if ($DryRun) {
            $existingNode = Get-ExistingNodeInfo
            if ($existingNode -and $existingNode.Version -ge $MinimumNodeVersion) {
                Write-Plan ("reuse Node {0} at {1}" -f $existingNode.Version, $existingNode.Exe)
            } else {
                Write-Plan "install Node 24 LTS >= 24.9 (winget OpenJS.NodeJS.LTS when elevated, otherwise the official zip under $root\node)"
            }
        } else {
            $node = Find-NodeExe -RootPath $root
            if ($node) {
                Write-Detail ("using Node {0} at {1}" -f $node.Version, $node.Exe)
            } else {
                Write-Detail 'no suitable Node found; installing Node 24 LTS'
                $node = Install-Node -RootPath $root -Preference $NodeInstall -SkipWinget:$nodeAttemptedUpfront
                Write-Detail ("using Node {0} at {1}" -f $node.Version, $node.Exe)
            }
            $env:Path = "$(Split-Path -Parent $node.Exe);$env:Path"
            Set-Content -LiteralPath (Join-Path $root 'node-path.txt') -Value $node.Exe -Encoding ASCII
        }
    }
    if ($isHub -or $serverTaskExists) {
        Write-Step 'Installing npm dependencies (npm ci)'
        if ($DryRun) {
            Write-Plan "cd `"$appDir`"; npm ci --include=dev"
        } else {
            $npmExe = Join-Path (Split-Path -Parent $node.Exe) 'npm.cmd'
            if (-not (Test-Path -LiteralPath $npmExe)) {
                throw "npm.cmd was not found next to $($node.Exe); reinstall Node 24.9+ and re-run the installer."
            }
            Push-Location $appDir
            try {
                # --include=dev: the server runs through tsx and the build needs
                # vite, so dev dependencies are required even if the caller's
                # environment sets NODE_ENV=production.
                Invoke-NativeCommand $npmExe @('ci', '--include=dev')
                Assert-LastExit 'npm ci' "Delete $appDir\node_modules and re-run; if node-pty fails to build, install Visual Studio Build Tools (Desktop development with C++) or rely on the win32 prebuilds."
            } finally {
                Pop-Location
            }
            Write-Detail 'dependencies installed'
        }

        Write-Step 'Building the web bundle (apps\web\dist)'
        if ($DryRun) {
            Write-Plan "cd `"$appDir`"; npm run build -w apps/web"
        } else {
            Push-Location $appDir
            try {
                Invoke-NativeCommand $npmExe @('run', 'build', '-w', 'apps/web')
                Assert-LastExit 'npm run build -w apps/web'
            } finally {
                Pop-Location
            }
            Write-Detail 'web bundle built'
        }
    } elseif (-not $DryRun -and -not $isTunnelNode) {
        Write-Detail 'node mode: skipping Node.js, npm ci, and web bundle build (Open Terminal only)'
    } elseif (-not $DryRun) {
        Write-Detail 'node mode (tunnel): Node.js ready for outbound tunnel client; skipping npm ci and web build'
    }

    $tunnelKeyPath = Join-Path $root 'tunnel.key'
    $tunnelEnvPath = Join-Path $etcDir 'tunnel.env'
    $tunnelClientDest = Join-Path $root 'bin\node-tunnel.mjs'
    if ($isTunnelNode) {
        if ($DryRun) {
            Write-Plan "install outbound tunnel client at $tunnelClientDest"
            if ($hasMigrationFlags) {
                Write-Plan "write ACL-protected $tunnelKeyPath and $tunnelEnvPath for device $DeviceId -> $Hub"
            }
        } else {
            $tunnelClientSrc = Join-Path $appDir 'scripts\install\node-tunnel.mjs'
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $tunnelClientDest) | Out-Null
            if (Test-Path -LiteralPath $tunnelClientSrc -PathType Leaf) {
                Copy-Item -LiteralPath $tunnelClientSrc -Destination $tunnelClientDest -Force
            } else {
                $effectiveHubForTunnel = $Hub
                if ([string]::IsNullOrWhiteSpace($effectiveHubForTunnel) -and (Test-Path -LiteralPath $tunnelEnvPath -PathType Leaf)) {
                    foreach ($envLine in (Get-Content -LiteralPath $tunnelEnvPath -ErrorAction SilentlyContinue)) {
                        if ($envLine -match '^\s*MOREHELM_HUB_URL\s*=\s*(.+)$') {
                            $effectiveHubForTunnel = $Matches[1].Trim().Trim("'").Trim('"')
                            break
                        }
                    }
                }
                if (-not [string]::IsNullOrWhiteSpace($effectiveHubForTunnel)) {
                    $dlUrl = $effectiveHubForTunnel.TrimEnd('/') + '/install/node-tunnel.mjs'
                    $dlParams = @{ Uri = $dlUrl; UseBasicParsing = $true; MaximumRedirection = 0 }
                    if ($cfAccessHeaders.Count -gt 0) { $dlParams['Headers'] = $cfAccessHeaders }
                    $dlResp = Invoke-WebRequest @dlParams
                    $dlText = [string]$dlResp.Content
                    if ($dlText -notmatch 'createNodeTunnelClient') {
                        throw "Hub at $dlUrl did not return a valid MoreHelm node-tunnel.mjs client (update the hub first)."
                    }
                    Write-ProtectedTextFile -Path $tunnelClientDest -Lines @($dlText)
                }
            }
            if ($hasMigrationFlags) {
                Remove-Item -LiteralPath (Join-Path $root 'tunnel.revoked') -Force -ErrorAction SilentlyContinue
                Write-ProtectedTextFile -Path $tunnelKeyPath -Lines @($TunnelToken.Trim())
                $tunnelEnvValues = [ordered]@{
                    MOREHELM_HUB_URL = $Hub.Trim().TrimEnd('/')
                    MOREHELM_DEVICE_ID = $DeviceId.Trim()
                    MOREHELM_OPEN_TERMINAL_PORT = "$TerminalPort"
                    MOREHELM_TUNNEL_KEY_FILE = $tunnelKeyPath
                    MOREHELM_OPEN_TERMINAL_KEY_FILE = $keyPath
                }
                if ($cfAccessClientId -and $cfAccessClientSecret) {
                    $tunnelEnvValues['CF_ACCESS_CLIENT_ID'] = $cfAccessClientId
                    $tunnelEnvValues['CF_ACCESS_CLIENT_SECRET'] = $cfAccessClientSecret
                }
                Write-MergedEnvFile -Path $tunnelEnvPath -Values $tunnelEnvValues
                Write-Detail "configured outbound tunnel credentials in $tunnelEnvPath and $tunnelKeyPath (current-user ACL)"
            }
        }
    }

    # ------------------------------------------------------------------
    # 6. uv + Open Terminal.
    # ------------------------------------------------------------------
    Write-Step 'Installing uv and the open-terminal tool'
    $uv = $null
    if ($DryRun) {
        Write-Plan "if uv is missing: download uv $UvVersion (pinned, SHA-256 verified) into ~\.local\bin"
        Write-Plan "uv tool install open-terminal==$OpenTerminalVersion (skipped when `"uv tool list`" already contains it)"
    } else {
        $uv = Find-UvExe
        if ($uv) {
            Write-Detail ("using uv at {0}" -f $uv)
        } else {
            Write-Detail 'uv not found; installing it'
            Install-Uv
            Update-ProcessPath
            $uv = Find-UvExe
        }
        if (-not $uv) {
            throw 'uv was installed but uv.exe could not be found. Open a new terminal, check "uv --version", then re-run the installer.'
        }
        $uvVersion = (Invoke-NativeCapture $uv @('--version')).Trim()
        if ($uvVersion) { Write-Detail $uvVersion }

        $toolList = Invoke-NativeCapture $uv @('tool', 'list')
        $installedOtVersion = $null
        foreach ($toolLine in ($toolList -split "`n")) {
            if ($toolLine -match '^\s*open-terminal\s+v?([0-9.]+)') {
                $installedOtVersion = $Matches[1]
                break
            }
        }
        if (-not $installedOtVersion) {
            Write-Detail "uv tool install open-terminal==$OpenTerminalVersion"
            Invoke-NativeCommand $uv @('tool', 'install', "open-terminal==$OpenTerminalVersion")
            Assert-LastExit "uv tool install open-terminal==$OpenTerminalVersion" 'Check network access; re-run the installer once uv works.'
        } elseif ($installedOtVersion -ne $OpenTerminalVersion) {
            Write-Detail "upgrading open-terminal from v$installedOtVersion to v$OpenTerminalVersion"
            $otTask = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
            if ($otTask -and $otTask.State -eq 'Running') {
                Stop-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
                Start-Sleep -Milliseconds 1200
            }
            Stop-OrphanedService -PidPath (Join-Path $root 'run\terminal.pid') -ProcessNames @('open-terminal') -Port $TerminalPort
            Invoke-NativeCommand $uv @('tool', 'install', '--force', "open-terminal==$OpenTerminalVersion")
            Assert-LastExit "uv tool install --force open-terminal==$OpenTerminalVersion" 'Check network access; stop MoreHelm Open Terminal and re-run the installer.'
        } else {
            Write-Detail "open-terminal v$installedOtVersion is already installed (uv tool list)"
        }
    }

    $openTerminalExe = $null
    if ($DryRun) {
        Write-Plan 'locate open-terminal.exe via "uv tool dir --bin" and record it in open-terminal-path.txt'
    } else {
        $openTerminalExe = Find-OpenTerminalExe -UvExe $uv
        if (-not $openTerminalExe) {
            throw 'open-terminal.exe was not found after "uv tool install". Check "uv tool dir --bin", then re-run the installer.'
        }
        Set-Content -LiteralPath (Join-Path $root 'open-terminal-path.txt') -Value $openTerminalExe -Encoding ASCII
        Write-Detail ("Open Terminal executable: {0}" -f $openTerminalExe)
    }

    # ------------------------------------------------------------------
    # 7. Open Terminal API key (generated once, then reused).
    # ------------------------------------------------------------------
    Write-Step 'Preparing the Open Terminal API key'
    # A supplied key only comes from the environment: other processes can read command-line arguments.
    if ($OpenTerminalApiKey -ne '') {
        throw '-OpenTerminalApiKey is not accepted: other programs on this computer can read command-line arguments. Set the MOREHELM_OPEN_TERMINAL_API_KEY environment variable instead.'
    }
    $suppliedApiKey = if ($env:MOREHELM_OPEN_TERMINAL_API_KEY) { $env:MOREHELM_OPEN_TERMINAL_API_KEY.Trim() } else { '' }
    $apiKey = $null
    if ($DryRun) {
        if ($suppliedApiKey -ne '') {
            Write-Plan 'use the key supplied with MOREHELM_OPEN_TERMINAL_API_KEY'
        } elseif (Test-Path -LiteralPath $keyPath) {
            Write-Plan "reuse the key stored in $keyPath"
        } else {
            Write-Plan "generate a random key in $keyPath (ACL: current user only)"
        }
    } else {
        New-Item -ItemType Directory -Force -Path $root | Out-Null
        if ($suppliedApiKey -ne '') {
            $apiKey = $suppliedApiKey
            if ($apiKey -notmatch '^[A-Za-z0-9._~+/=-]{8,}$') {
                throw 'The MOREHELM_OPEN_TERMINAL_API_KEY value is not a valid API key (use at least 8 URL-safe characters).'
            }
            Write-Detail 'using the key supplied with MOREHELM_OPEN_TERMINAL_API_KEY'
        } else {
            $apiKey = Read-ApiKey $keyPath
            if ($apiKey) {
                Write-Detail 'reusing the stored Open Terminal API key'
            } else {
                $apiKey = New-RandomSecret
                Write-Detail 'generated a new Open Terminal API key'
            }
        }
        Write-ProtectedTextFile -Path $keyPath -Lines @($apiKey)
    }
    if ($DryRun) {
        Write-Plan "write the Open Terminal CORS origins ($otCorsOrigins) to $otCorsPath"
    } else {
        Write-ProtectedTextFile -Path $otCorsPath -Lines @($otCorsOrigins)
        Write-Detail "Open Terminal CORS origins restricted to: $otCorsOrigins"
    }

    $sandboxEnvPath = Join-Path $etcDir 'sandbox.env'
    $sandboxLauncherPath = Join-Path $root 'bin\morehelm-terminal-sandbox.ps1'
    $nodeCliDest = Join-Path $root 'bin\morehelm-node.ps1'
    $sandboxValues = [ordered]@{
        MOREHELM_SANDBOX_MODE = $sandboxMode
        MOREHELM_SANDBOX_BACKEND = $sandboxBackendKey
        MOREHELM_SANDBOX_NETWORK = $sandboxNetworkKey
        MOREHELM_SANDBOX_ROOT = $resolvedSandboxRoot
        MOREHELM_SANDBOX_RUNTIME = $sandboxRuntimeExe
    }
    if ($DryRun) {
        Write-Plan "write sandbox policy (mode=$sandboxMode, backend=$sandboxBackendKey, network=$sandboxNetworkKey) to $sandboxEnvPath"
        if ($sandboxMode -ne 'none') {
            Write-Plan "write fail-closed container sandbox launcher to $sandboxLauncherPath"
        }
        Write-Plan "install node helper CLI at $nodeCliDest"
    } else {
        Write-MergedEnvFile -Path $sandboxEnvPath -Values $sandboxValues
        if ($sandboxMode -ne 'none') {
            Write-SandboxedTerminalLauncher -Path $sandboxLauncherPath
        }
        $nodeCliSrc = Join-Path $appDir 'scripts\install\morehelm-node.ps1'
        if (-not (Test-Path -LiteralPath $nodeCliSrc -PathType Leaf) -and $PSScriptRoot) {
            $nodeCliSrc = Join-Path $PSScriptRoot 'morehelm-node.ps1'
        }
        if (Test-Path -LiteralPath $nodeCliSrc -PathType Leaf) {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $nodeCliDest) | Out-Null
            Copy-Item -LiteralPath $nodeCliSrc -Destination $nodeCliDest -Force
            Write-Detail "installed node helper CLI: $nodeCliDest"
        }
    }

    # ------------------------------------------------------------------
    # 8. Hub auth secrets and protected environment (hub only).
    # ------------------------------------------------------------------
    $setupToken = ''
    $showSetupToken = $false
    if ($isHub) {
        Write-Step 'Preparing hub authentication and protected configuration'
        $hubInstallPreexisting = $serverTaskExists -or $hubEnvExistedAtStart -or $hubDataExistedAtStart
        $instanceSecret = [string]$existingHubEnv['INSTANCE_SECRET_KEY']
        if (-not [string]::IsNullOrWhiteSpace($instanceSecret)) {
            Write-Detail 'reusing the stored INSTANCE_SECRET_KEY'
        } elseif ($DryRun) {
            $instanceSecret = '<generated-on-first-run>'
            Write-Plan 'generate a random 32-byte INSTANCE_SECRET_KEY (current-user ACL env file)'
        } else {
            $instanceSecret = New-RandomSecret
            Write-Detail 'generated a new 32-byte INSTANCE_SECRET_KEY'
        }

        $storedSetupToken = [string]$existingHubEnv['MOREHELM_SETUP_TOKEN']
        if (-not [string]::IsNullOrWhiteSpace($storedSetupToken)) {
            $setupToken = $storedSetupToken
            Write-Detail 'reusing MOREHELM_SETUP_TOKEN (not printing it again)'
        } elseif ($hubInstallPreexisting) {
            # Existing users do not need a bootstrap token. Leave upgraded hubs
            # unchanged; only a genuinely fresh configuration receives one.
            Write-Detail 'existing hub has no setup token; leaving MOREHELM_SETUP_TOKEN unset'
        } elseif ($DryRun) {
            $setupToken = '<generated-on-first-run>'
            $showSetupToken = $true
            Write-Plan 'generate a random 32-byte first-run MOREHELM_SETUP_TOKEN (current-user ACL env file)'
        } else {
            $setupToken = New-RandomSecret
            $showSetupToken = $true
            Write-Detail 'generated a new 32-byte first-run setup token'
        }

        $allowRegistration = [string]$existingHubEnv['ALLOW_REGISTRATION']
        if ([string]::IsNullOrWhiteSpace($allowRegistration)) { $allowRegistration = 'false' }
        $autoConnectHubTerminal = -not $NoAutoConnectTerminal
        $allowLocalTerminal = [string]$existingHubEnv['MOREHELM_ALLOW_LOCAL_TERMINAL']
        if ($AllowLocalTerminal) {
            $allowLocalTerminal = '1'
        }
        $canPrompt = (-not $DryRun) -and (-not $NonInteractive) -and [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
        if ($canPrompt) {
            if (-not $NoAutoConnectTerminal -and [string]::IsNullOrWhiteSpace([string]$existingHubEnv['MOREHELM_HUB_OPEN_TERMINAL_URL'])) {
                $ans = Read-Host 'Auto-connect this computer''s Open Terminal device to MoreHelm? [Y/n]'
                if ($ans -match '^(?i)n') { $autoConnectHubTerminal = $false }
            }
            if (-not $AllowLocalTerminal -and [string]::IsNullOrWhiteSpace($allowLocalTerminal)) {
                $ans = Read-Host 'Trusted single-user hub: also allow direct local hub access (MOREHELM_ALLOW_LOCAL_TERMINAL=1)? [y/N]'
                if ($ans -match '^(?i)y') { $allowLocalTerminal = '1' } else { $allowLocalTerminal = '0' }
            }
        }
        if ([string]::IsNullOrWhiteSpace($allowLocalTerminal)) { $allowLocalTerminal = '0' }
        $databaseUrl = 'pglite:///' + ($dataDir -replace '\\', '/')
        $hubValues = [ordered]@{
            NODE_ENV = 'production'
            HOST = '127.0.0.1'
            PORT = "$ServerPort"
            PUBLIC_URL = $serverUrl
            DATABASE_URL = $databaseUrl
            WEB_DIST = (Join-Path $appDir 'apps\web\dist')
            INSTANCE_SECRET_KEY = $instanceSecret
            ALLOW_REGISTRATION = $allowRegistration
            MOREHELM_ALLOW_LOCAL_TERMINAL = $allowLocalTerminal
        }
        if ($autoConnectHubTerminal) {
            $hubValues['MOREHELM_HUB_OPEN_TERMINAL_URL'] = $terminalUrl
            $hubValues['MOREHELM_HUB_OPEN_TERMINAL_TOKEN'] = $apiKey
            $hubValues['MOREHELM_HUB_OPEN_TERMINAL_NAME'] = $env:COMPUTERNAME
            $hubValues['MOREHELM_HUB_SANDBOX_MODE'] = $sandboxMode
            $hubValues['MOREHELM_HUB_SANDBOX_BACKEND'] = if ($sandboxMode -ne 'none') { 'container' } else { $sandboxBackendKey }
            $hubValues['MOREHELM_HUB_SANDBOX_NETWORK'] = $sandboxNetworkKey
            $hubValues['MOREHELM_HUB_SANDBOX_ROOT'] = if ($sandboxMode -ne 'none') { $resolvedSandboxRoot } else { '' }
        }
        if (-not [string]::IsNullOrWhiteSpace($setupToken)) {
            $hubValues['MOREHELM_SETUP_TOKEN'] = $setupToken
        }
        if ($serverUrl -match '(?i)^https://') {
            # The hub itself stays on loopback; trust only the local HTTPS proxy.
            $hubValues['TRUST_PROXY'] = 'loopback'
        }

        if ($DryRun) {
            Write-Plan "write $hubEnvPath with a current-user-only ACL; preserve existing secrets and unmanaged settings"
        } else {
            Write-MergedEnvFile -Path $hubEnvPath -Values $hubValues
        }
    }

    # ------------------------------------------------------------------
    # 8b. OpenCode, before the services start so Open Terminal finds it. A
    #     container sandbox brings its own tools and cannot see host programs.
    # ------------------------------------------------------------------
    $agentReady = $true
    if ($sandboxMode -eq 'none') {
        Write-Step 'Checking OpenCode (runs the agent)'
        if ($DryRun) {
            Write-Plan "reuse OpenCode 2.x, or install Node.js if needed and @opencode/cli@$OpenCodeVersion under $root\opencode"
        } else {
            $agentReady = Install-OpenCode -RootPath $root -NodePreference $NodeInstall -SkipWingetNode:$nodeAttemptedUpfront
        }
        $agentsScript = Join-Path $sourceDir 'scripts\install\agents.ps1'
        if (-not $DryRun -and (Test-Path -LiteralPath $agentsScript)) {
            . $agentsScript
            $node = Find-NodeExe -RootPath $root
            if ($node) { Install-Agents -RootPath $root -Node $node.Exe -WithCodex:$WithCodex -WithGemini:$WithGemini }
        }
    }

    # ------------------------------------------------------------------
    # 9. Logon Scheduled Tasks.
    # ------------------------------------------------------------------
    Write-Step 'Registering logon scheduled tasks'
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $windowsPowerShell)) {
        $fallbackPowerShell = Get-CommandPath 'powershell.exe'
        if (-not $fallbackPowerShell) {
            throw 'Windows PowerShell (powershell.exe) was not found; it is required for the logon tasks.'
        }
        $windowsPowerShell = $fallbackPowerShell
    }

    if (-not $DryRun) {
        if (-not (Test-Path -LiteralPath $launcherScript)) {
            throw "The scheduled-task launcher was not found at $launcherScript. Delete $sourceDir and re-run the installer."
        }
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    }

    $account = Get-TaskAccountName
    Write-Detail "task account: $account (interactive logon, limited rights)"

    if ($isHub) {
        Register-MoreHelmTask -TaskName $ServerTaskName `
            -Description 'MoreHelm server (loopback 127.0.0.1, file-backed PGlite) started at logon.' `
            -Role 'server' `
            -PowerShellExe $windowsPowerShell `
            -LauncherScript $launcherScript `
            -RootPath $root `
            -Account $account `
            -ServerPortArg $ServerPort `
            -TerminalPortArg $TerminalPort `
            -TerminalBindArg $terminalBindHost `
            -PlanOnly:$DryRun
    }

    $terminalLauncherScript = if ($sandboxMode -ne 'none') { $sandboxLauncherPath } else { $launcherScript }
    Register-MoreHelmTask -TaskName $TerminalTaskName `
        -Description 'Open Terminal device server (loopback 127.0.0.1) started at logon.' `
        -Role 'terminal' `
        -PowerShellExe $windowsPowerShell `
        -LauncherScript $terminalLauncherScript `
        -RootPath $root `
        -Account $account `
        -ServerPortArg $ServerPort `
        -TerminalPortArg $TerminalPort `
        -TerminalBindArg $terminalBindHost `
        -PlanOnly:$DryRun

    # ------------------------------------------------------------------
    # 10. Start / restart the tasks and verify they answer.
    # ------------------------------------------------------------------
    Write-Step 'Starting services'
    if ($isHub) {
        Restart-MoreHelmTask -TaskName $ServerTaskName `
            -PidPath (Join-Path $root 'run\server.pid') `
            -ProcessNames @('node') `
            -Port $ServerPort `
            -PlanOnly:$DryRun
    }
    if (-not $DryRun) {
        Stop-StaleOpenTerminalContainer
        Clear-TerminalPort -Url $terminalUrl -Key $apiKey -PidPath (Join-Path $root 'run\terminal.pid') -Port $TerminalPort
        Remove-Item -LiteralPath (Join-Path $root 'run\terminal.user-stopped') -Force -ErrorAction SilentlyContinue
    }
    Restart-MoreHelmTask -TaskName $TerminalTaskName `
        -PidPath (Join-Path $root 'run\terminal.pid') `
        -ProcessNames @('open-terminal', 'docker', 'podman') `
        -Port $TerminalPort `
        -PlanOnly:$DryRun

    # Node mode never registers the hub task, but if this machine was already a
    # hub the updater stopped it above; put it back so a device-host install
    # does not take the hub down.
    if (-not $isHub -and $serverTaskWasRunning) {
        Write-Detail 'restarting the existing MoreHelm Server task (it was running before this update)'
        Restart-MoreHelmTask -TaskName $ServerTaskName `
            -PidPath (Join-Path $root 'run\server.pid') `
            -ProcessNames @('node') `
            -Port $ServerPort `
            -PlanOnly:$DryRun
    }

    if (-not $DryRun) {
        Write-Step 'Verifying services'
        if ($isHub -or $serverTaskWasRunning) {
            Write-Detail "waiting for $localServerUrl/health ..."
            if (-not (Wait-ForHttpOk "$localServerUrl/health" 45)) {
                Show-TaskFailure -TaskName $ServerTaskName -LogPath (Join-Path $logDir 'server.log')
                throw "The MoreHelm server did not answer on $localServerUrl/health. Check the log above and the task in Task Scheduler, then re-run the installer."
            }
            Write-Detail "server is healthy on $localServerUrl (public URL: $serverUrl)"
        }
        $terminalProbeHost = if ($terminalBindHost -in @('0.0.0.0', '::', '*')) { '127.0.0.1' } else { $terminalBindHost }
        $terminalWaitTimeout = if ($sandboxMode -ne 'none') { 120 } else { 45 }
        Write-Detail "waiting for Open Terminal on $($terminalProbeHost):$TerminalPort ..."
        if (-not (Wait-ForTcp $terminalProbeHost $TerminalPort $terminalWaitTimeout)) {
            Show-TaskFailure -TaskName $TerminalTaskName -LogPath (Join-Path $logDir 'terminal.log')
            throw "Open Terminal did not start listening on $($terminalProbeHost):$TerminalPort. Check the log above and the task in Task Scheduler, then re-run the installer."
        }
        Assert-TerminalKey -Url $terminalUrl -Key $apiKey -TimeoutSeconds $terminalWaitTimeout
        Write-Detail 'Open Terminal is listening and accepts the key'
        if (-not $isHub -and -not $isTunnelNode) {
            $canPromptFirewall = (-not $NonInteractive) -and (-not $adminBatch.Attempted) -and [Environment]::UserInteractive
            Add-TerminalFirewallRule -BindHost $terminalBindHost -Port $TerminalPort -HubUrl $Hub -CanPrompt:$canPromptFirewall
        } elseif ($isTunnelNode) {
            Write-Detail 'outbound tunnel mode: skipping Windows Firewall rule (zero inbound ports required)'
        }
    }

    # ------------------------------------------------------------------
    # 11. Summary.
    # ------------------------------------------------------------------
    Write-Step 'Done'
    if ($isHub) {
        Write-Host "  MoreHelm:     $serverUrl" -ForegroundColor Green
        Write-Detail '               sign in, or create the first account if none exists'
        Write-Detail ("               database: pglite:///" + ($dataDir -replace '\\', '/'))
        Write-Detail "                         ($dataDir, survives restarts)"
        Write-Detail "               config: $hubEnvPath (current-user ACL)"
        Write-Detail "               log:    $(Join-Path $logDir 'server.log')"
        if ($showSetupToken) {
            $setupTokenDisplay = $setupToken
            if ($DryRun) { $setupTokenDisplay = '<generated-on-first-run>' }
            Write-Host "  Setup token (shown once): $setupTokenDisplay" -ForegroundColor Green
            Write-Detail '               choose Create account and paste this into Setup token'
            Write-Detail '               the first account becomes owner; later public registration is disabled'
        } else {
            Write-Detail '  Setup tokens are not echoed on re-runs; read MOREHELM_SETUP_TOKEN from hub.env if prompted.'
        }
    }
    Write-Host "  Open Terminal:  $terminalUrl"
    Write-Detail "               sandbox: $sandboxMode (backend: $sandboxBackendKey, network: $sandboxNetworkKey)"
    if ($resolvedSandboxRoot) { Write-Detail "               workspace root: $resolvedSandboxRoot" }
    Write-Detail "               log:   $(Join-Path $logDir 'terminal.log')"
    # The key itself is never printed: installer output lands in scrollback,
    # terminal logs, screenshots and bug reports. Name the protected file.
    Write-Host "  API key:        stored in $keyPath (current-user ACL; not printed - it is a secret)" -ForegroundColor Green
    Write-Host ''
    Write-Host '  Tasks (per-user, start automatically at logon):'
    if ($isHub) { Write-Detail "- $ServerTaskName" }
    Write-Detail "- $TerminalTaskName"
    if (-not $isHub -and $serverTaskExists) {
        if ($serverTaskWasRunning) {
            Write-Detail "- $ServerTaskName (existing hub task, restarted)"
        } else {
            Write-Detail "- $ServerTaskName (existing hub task, left stopped)"
        }
    }
    Write-Host ''
    Write-Host '  Manage:'
    if ($isHub -or $serverTaskExists) { Write-Detail "Stop server:      Stop-ScheduledTask -TaskName '$ServerTaskName'" }
    Write-Detail "Stop terminal:    Stop-ScheduledTask -TaskName '$TerminalTaskName'"
    if ($isHub -or $serverTaskExists) { Write-Detail "Start server:     Start-ScheduledTask -TaskName '$ServerTaskName'" }
    Write-Detail "Start terminal:   Start-ScheduledTask -TaskName '$TerminalTaskName'"
    Write-Detail "Node helper CLI:  powershell -NoProfile -ExecutionPolicy Bypass -File `"$nodeCliDest`" status|doctor|logs|restart"
    if ($isHub -or $serverTaskExists) {
        $updateScript = Join-Path $appDir 'scripts\update\update.ps1'
        Write-Detail "Safe update:      powershell -NoProfile -ExecutionPolicy Bypass -File `"$updateScript`""
        Write-Detail "                  creates a private backup in $(Join-Path $root 'backups') and rolls back on failure"
    }
    Write-Detail 'Repair/config:    re-run the same installer command; existing secrets are reused'
    Write-Host ''
    if (-not $isHub -and -not $DryRun) {
        $sandboxPayload = [ordered]@{
            mode = $sandboxMode
            backend = if ($sandboxMode -ne 'none') { 'container' } else { $sandboxBackendKey }
            network = $sandboxNetworkKey
        }
        if ($sandboxMode -ne 'none' -and -not [string]::IsNullOrWhiteSpace($resolvedSandboxRoot)) {
            $sandboxPayload['workspaceRoot'] = $resolvedSandboxRoot
        }
        if (-not $isTunnelNode) {
            $pairPayload = [ordered]@{ v = 1; name = $env:COMPUTERNAME; baseUrl = $terminalUrl; token = $apiKey; sandbox = $sandboxPayload } | ConvertTo-Json -Compress -Depth 4
            $pairingString = 'morehelm-pair:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pairPayload))
            Write-Host '  Pairing:'
            Write-Detail "Pairing string (SECRET - it contains the API token; treat it like a password): $pairingString"
            Write-Detail '  Paste it in the hub Devices panel (Pair a new node) to register without the form.'
        } else {
            Write-Host '  Outbound Tunnel:'
            Write-Detail "Transport: outbound HTTPS tunnel (local Open Terminal stays on $terminalUrl; no inbound firewall rules)."
        }
        if ($PairCode -and -not $Hub) {
            Write-Warn '-PairCode needs -Hub <hub base URL>; skipping automatic pairing.'
        } elseif ($PairCode) {
            if ($Hub -match '^http://') {
                try {
                    if (-not ([Uri]$Hub).IsLoopback) {
                        Write-Warn "Pairing with $Hub sends the pairing code and this device's API token over plain http:// to a non-local host, unencrypted. Use an https:// hub URL (for example a Tailscale Serve or Cloudflare Tunnel URL) unless this network is trusted."
                    }
                } catch { }
            }
            try {
                $machineIdPath = Join-Path $etcDir 'machine.id'
                $machineId = ''
                if (Test-Path -LiteralPath $machineIdPath) {
                    $machineId = (Get-Content -LiteralPath $machineIdPath -Raw -ErrorAction SilentlyContinue)
                    if ($machineId) { $machineId = $machineId.Trim() }
                }
                if (-not $machineId) {
                    # Random on purpose: the hub lets whoever holds it replace this device.
                    $machineId = [guid]::NewGuid().ToString()
                    Write-ProtectedTextFile -Path $machineIdPath -Lines @($machineId)
                }
                if ($isTunnelNode) {
                    $claimBody = [ordered]@{ $claimField = $PairCode; name = $env:COMPUTERNAME; transport = 'tunnel'; sandbox = $sandboxPayload }
                } else {
                    $claimBody = [ordered]@{ $claimField = $PairCode; name = $env:COMPUTERNAME; baseUrl = $terminalUrl; token = $apiKey; sandbox = $sandboxPayload }
                }
                if ($machineId) { $claimBody['machineId'] = $machineId }
                $claimBody = $claimBody | ConvertTo-Json -Compress -Depth 4
                $claimParams = @{
                    Method = 'Post'
                    Uri = ($Hub.TrimEnd('/') + '/api/pair/claim')
                    ContentType = 'application/json'
                    Body = $claimBody
                    MaximumRedirection = 0
                }
                if ($cfAccessHeaders.Count -gt 0) { $claimParams['Headers'] = $cfAccessHeaders }
                $claimResp = Invoke-RestMethod @claimParams
                if ($isTunnelNode -and $claimResp -and $claimResp.deviceId -and $claimResp.tunnelToken) {
                    Remove-Item -LiteralPath (Join-Path $root 'tunnel.revoked') -Force -ErrorAction SilentlyContinue
                    Write-ProtectedTextFile -Path $tunnelKeyPath -Lines @("$($claimResp.tunnelToken)".Trim())
                    $tunnelEnvValues = [ordered]@{
                        MOREHELM_HUB_URL = $Hub.Trim().TrimEnd('/')
                        MOREHELM_DEVICE_ID = "$($claimResp.deviceId)".Trim()
                        MOREHELM_OPEN_TERMINAL_PORT = "$TerminalPort"
                        MOREHELM_TUNNEL_KEY_FILE = $tunnelKeyPath
                        MOREHELM_OPEN_TERMINAL_KEY_FILE = $keyPath
                    }
                    if ($cfAccessClientId -and $cfAccessClientSecret) {
                        $tunnelEnvValues['CF_ACCESS_CLIENT_ID'] = $cfAccessClientId
                        $tunnelEnvValues['CF_ACCESS_CLIENT_SECRET'] = $cfAccessClientSecret
                    }
                    Write-MergedEnvFile -Path $tunnelEnvPath -Values $tunnelEnvValues
                    Stop-OrphanedService -PidPath (Join-Path $root 'run\tunnel.pid') -ProcessNames @('node') -Port 0
                    Restart-MoreHelmTask -TaskName $TerminalTaskName `
                        -PidPath (Join-Path $root 'run\terminal.pid') `
                        -ProcessNames @('open-terminal', 'docker', 'podman') `
                        -Port $TerminalPort
                    Write-Host "  Paired with $Hub (outbound tunnel) - this device now appears in the hub's Devices panel." -ForegroundColor Green
                } else {
                    Write-Host "  Paired with $Hub - this device now appears in the hub's Devices panel." -ForegroundColor Green
                }
            } catch {
                if ($isTunnelNode) {
                    Write-Warn "Could not pair with $Hub ($($_.Exception.Message)). Create a fresh pairing code in Devices and re-run this command."
                } else {
                    Write-Warn "Could not pair with $Hub ($($_.Exception.Message)). The install itself succeeded - use the pairing string above instead."
                }
            }
        }
        Write-Host ''
    }
    Write-Host '  Next steps:'
    if ($isHub) {
        Write-Detail "1. Open $serverUrl and sign in, or use the first-account instructions above."
        Write-Detail '2. In the Devices panel (left sidebar), click Connect this hub or add the device:'
        Write-Detail "   name 'This machine', kind 'open-terminal', base URL $terminalUrl, token = the API key stored in $keyPath."
        Write-Detail '   Select that Open Terminal device for Terminal/Files/Browser/Desktop; local PTY is disabled.'
        Write-Detail '3. For HTTPS on this loopback hub, re-run with -PublicUrl <the https origin> (a Tailscale Serve URL or your Cloudflare Tunnel hostname).'
        Write-Detail '   The protected env stores PUBLIC_URL and TRUST_PROXY=loopback; no secret enters task arguments.'
    } elseif ($isTunnelNode) {
        Write-Detail '1. This computer connects out to your MoreHelm hub over HTTPS (zero inbound firewall rules or client VPN).'
        Write-Detail "   Local Open Terminal listens strictly on $terminalUrl (key file: $keyPath stays on this PC)."
        Write-Detail '2. If pairing did not complete, create a new pairing code or use Switch to Tunnel / Rotate tunnel key in Devices and re-run the generated command.'
        if ($serverTaskWasRunning) {
            Write-Detail "3. The existing MoreHelm server was restarted and answers on $serverUrl."
        }
    } else {
        Write-Detail '1. If automatic pairing did not run, open Devices in your MoreHelm account and paste the pairing string above (or enter the URL and key manually).'
        Write-Detail "   base URL: $terminalUrl, token file: $keyPath"
        Write-Detail '   Select this Open Terminal device to use Chat, Terminal, Files, Browser, and Desktop.'
        Write-Detail '2. Open Terminal binds to your Tailscale IP in node mode when detected, or loopback otherwise;'
        Write-Detail '   pass -TerminalBind <ip> if you need a specific interface.'
        if ($serverTaskWasRunning) {
            Write-Detail "3. The existing MoreHelm server was restarted and answers on $serverUrl."
        }
    }
    if (-not $agentReady) { Write-AgentHint }
    Write-Host ''
    if ($DryRun) {
        Write-Host 'Dry run complete: no files were written, no packages installed and no tasks registered.' -ForegroundColor Yellow
    } else {
        Write-Host 'Installation complete. Re-running this command is safe (it updates and restarts).' -ForegroundColor Green
    }
}

try {
    Invoke-Install
    exit 0
} catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host 'Installation stopped. Fix the problem above and re-run the same command.' -ForegroundColor Red
    exit 1
}
