#Requires -Version 5.1
<#
.SYNOPSIS
    MoreHelm node helper CLI for Windows (zero external dependencies).

.DESCRIPTION
    Installed to <prefix>\bin\morehelm-node.ps1 by scripts\install\install.ps1.
    Supports:
      status   - Show Scheduled Task state, Open Terminal health, and tunnel status
      doctor   - Run redacted diagnostics (never prints API keys or tokens)
      logs     - Tail node log files (-Lines N, -Follow, -Target all|open-terminal|tunnel|server)
      restart  - Restart the "MoreHelm Open Terminal" Scheduled Task

.NOTES
    Windows PowerShell 5.1 and PowerShell 7 are both supported.
    This script is strictly ASCII-only.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Command = 'help',

    [string]$Prefix = '',

    [int]$Lines = 100,

    [switch]$Follow,

    [ValidateSet('all', 'open-terminal', 'terminal', 'tunnel', 'server')]
    [string]$Target = 'all',

    [switch]$DryRun,

    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

$ErrorActionPreference = 'Stop'

# MoreHelm node helper CLI
$TerminalTaskName = 'MoreHelm Open Terminal'
$ServerTaskName = 'MoreHelm Server'

function Show-NodeCliUsage {
    @'
MoreHelm node helper CLI (Windows)

Usage:
  morehelm-node.ps1 <command> [options]

Commands:
  status                    Show task state, Open Terminal health, and tunnel status
  doctor                    Run redacted diagnostics (never prints keys or tokens)
  logs [-Lines N] [-Follow] [-Target all|open-terminal|tunnel|server]
                            Show recent node log lines (default: 100)
  restart [-DryRun]         Restart the "MoreHelm Open Terminal" Scheduled Task
  help                      Show this help

Options:
  -Prefix DIR               Override install prefix (default: auto-detected or %USERPROFILE%\.morehelm)
  -Lines N / --lines N      Number of log lines to display (default: 100)
  -Follow                   Follow log output (logs command)
  -Target NAME              Log target: all, open-terminal, tunnel, server
  -DryRun                   Print restart action without executing it
'@ | Write-Host
}

# Parse POSIX-style extra args (e.g. --lines 50, --prefix C:\...) for convenience.
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
    $idx = 0
    while ($idx -lt $ExtraArgs.Count) {
        $arg = [string]$ExtraArgs[$idx]
        if ($arg -eq '--lines' -or $arg -eq '-n') {
            if (($idx + 1) -ge $ExtraArgs.Count) { throw "$arg requires a positive integer." }
            $Lines = [int]$ExtraArgs[$idx + 1]
            $idx += 2
        } elseif ($arg -match '^--lines=(\d+)$') {
            $Lines = [int]$Matches[1]
            $idx++
        } elseif ($arg -eq '--prefix') {
            if (($idx + 1) -ge $ExtraArgs.Count) { throw '--prefix requires a value.' }
            $Prefix = [string]$ExtraArgs[$idx + 1]
            $idx += 2
        } elseif ($arg -match '^--prefix=(.+)$') {
            $Prefix = [string]$Matches[1]
            $idx++
        } elseif ($arg -eq '--follow' -or $arg -eq '-f') {
            $Follow = $true
            $idx++
        } elseif ($arg -eq '--dry-run') {
            $DryRun = $true
            $idx++
        } elseif ($arg -eq '--target') {
            if (($idx + 1) -ge $ExtraArgs.Count) { throw '--target requires a value.' }
            $Target = [string]$ExtraArgs[$idx + 1]
            $idx += 2
        } elseif ($arg -match '^--target=(.+)$') {
            $Target = [string]$Matches[1]
            $idx++
        } elseif ($arg -eq '-h' -or $arg -eq '--help') {
            Show-NodeCliUsage
            exit 0
        } else {
            throw "Unknown argument: $arg"
        }
    }
}

if ($Lines -lt 1) {
    throw "Lines must be a positive integer (got $Lines)."
}

function Resolve-NodePrefix([string]$ExplicitPrefix) {
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPrefix)) {
        return [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($ExplicitPrefix))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:MOREHELM_PREFIX)) {
        return [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($env:MOREHELM_PREFIX))
    }
    if ($PSScriptRoot) {
        $leaf = Split-Path -Leaf $PSScriptRoot
        if ($leaf -eq 'bin') {
            $parent = Split-Path -Parent $PSScriptRoot
            if ((Test-Path -LiteralPath (Join-Path $parent 'etc')) -or (Test-Path -LiteralPath (Join-Path $parent 'logs'))) {
                return $parent
            }
        }
    }
    return (Join-Path $env:USERPROFILE '.morehelm')
}

# Safe non-executing parser for installer-written env files.
function Read-NodeEnvFile([string]$Path) {
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $values }
    foreach ($line in [IO.File]::ReadLines($Path)) {
        $m = [regex]::Match($line, '^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
        if (-not $m.Success) { continue }
        $key = $m.Groups[2].Value
        $raw = $m.Groups[3].Value.Trim()
        if ($raw.Length -ge 2 -and $raw.StartsWith("'") -and $raw.EndsWith("'")) {
            $raw = $raw.Substring(1, $raw.Length - 2).Replace("'\''", "'")
        } elseif ($raw.Length -ge 2 -and $raw.StartsWith('"') -and $raw.EndsWith('"')) {
            $raw = $raw.Substring(1, $raw.Length - 2)
        }
        $values[$key] = $raw
    }
    return $values
}

function Get-SanitizedUrl([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) { return 'not configured' }
    $clean = $Url -replace '[?#].*$', ''
    $clean = $clean -replace '^(https?://)[^/@]+@', '$1***@'
    return $clean
}

function Format-ByteCount([long]$Bytes) {
    if ($Bytes -ge 1048576) { return ('{0:N2} MiB' -f ($Bytes / 1048576.0)) }
    if ($Bytes -ge 1024) { return ('{0:N1} KiB' -f ($Bytes / 1024.0)) }
    return ('{0} B' -f $Bytes)
}

function Get-ScheduledTaskSummary([string]$TaskName) {
    try {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if (-not $task) {
            return @{ Installed = $false; Running = $false; Summary = "not registered ($TaskName)" }
        }
        $state = "$($task.State)"
        $running = ($state -eq 'Running')
        return @{ Installed = $true; Running = $running; Summary = ("{0} (Scheduled Task '{1}')" -f $state, $TaskName) }
    } catch {
        return @{ Installed = $false; Running = $false; Summary = "unknown (ScheduledTasks module unavailable)" }
    }
}

function Test-PidRunning([string]$PidPath) {
    if (-not (Test-Path -LiteralPath $PidPath -PathType Leaf)) { return $null }
    $raw = ("$(Get-Content -LiteralPath $PidPath -TotalCount 1 -ErrorAction SilentlyContinue)").Trim()
    $parsed = 0
    if (-not [int]::TryParse($raw, [ref]$parsed) -or $parsed -le 0) { return $null }
    $proc = Get-Process -Id $parsed -ErrorAction SilentlyContinue
    if ($proc) { return $parsed }
    return $null
}

function Test-OpenTerminalHealth([string]$BindHost, [int]$Port) {
    $probeHost = if ([string]::IsNullOrWhiteSpace($BindHost) -or $BindHost -in @('0.0.0.0', '*')) {
        '127.0.0.1'
    } elseif ($BindHost -eq '::') {
        '[::1]'
    } elseif ($BindHost.Contains(':') -and -not $BindHost.StartsWith('[')) {
        '[{0}]' -f $BindHost
    } else {
        $BindHost
    }
    $url = "http://${probeHost}:${Port}/health"
    try {
        $resp = Invoke-WebRequest -Uri $url -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
        if ($resp.StatusCode -eq 200) {
            return @{ Ok = $true; Summary = "healthy (HTTP 200 at $url)" }
        }
        return @{ Ok = $false; Summary = "unhealthy (HTTP $($resp.StatusCode) at $url)" }
    } catch {
        return @{ Ok = $false; Summary = "unreachable ($url)" }
    }
}

function Get-NodeTerminalPort([string]$RootPath) {
    $tunnelEnv = Read-NodeEnvFile (Join-Path $RootPath 'etc\tunnel.env')
    if ($tunnelEnv.ContainsKey('MOREHELM_OPEN_TERMINAL_PORT')) {
        $p = 0
        if ([int]::TryParse([string]$tunnelEnv['MOREHELM_OPEN_TERMINAL_PORT'], [ref]$p) -and $p -ge 1 -and $p -le 65535) {
            return $p
        }
    }
    return 18080
}

function Invoke-StatusCommand([string]$RootPath) {
    $etcDir = Join-Path $RootPath 'etc'
    $logDir = Join-Path $RootPath 'logs'
    $runDir = Join-Path $RootPath 'run'
    $tunnelEnvPath = Join-Path $etcDir 'tunnel.env'
    $tunnelKeyPath = Join-Path $RootPath 'tunnel.key'
    $tunnelRevokedPath = Join-Path $RootPath 'tunnel.revoked'
    $sandboxEnv = Read-NodeEnvFile (Join-Path $etcDir 'sandbox.env')
    $sandboxMode = if ($sandboxEnv.ContainsKey('MOREHELM_SANDBOX_MODE') -and $sandboxEnv['MOREHELM_SANDBOX_MODE']) {
        [string]$sandboxEnv['MOREHELM_SANDBOX_MODE']
    } else {
        'none'
    }
    $transport = if ((Test-Path -LiteralPath $tunnelEnvPath -PathType Leaf) -or (Test-Path -LiteralPath $tunnelKeyPath -PathType Leaf)) {
        'tunnel'
    } else {
        'direct'
    }
    $port = Get-NodeTerminalPort $RootPath
    $taskInfo = Get-ScheduledTaskSummary $TerminalTaskName
    $termPid = Test-PidRunning (Join-Path $runDir 'terminal.pid')
    $health = Test-OpenTerminalHealth '127.0.0.1' $port

    Write-Host 'MoreHelm Node Status'
    Write-Host "  prefix:         $RootPath"
    Write-Host "  transport:      $transport"
    Write-Host "  sandbox:        $sandboxMode"
    Write-Host ("  service:        {0}{1}" -f $taskInfo.Summary, $(if ($termPid) { " [pid=$termPid]" } else { '' }))
    Write-Host ("  open-terminal:  {0}" -f $health.Summary)

    if ($transport -eq 'tunnel') {
        $tunnelEnv = Read-NodeEnvFile $tunnelEnvPath
        $hubUrl = Get-SanitizedUrl ([string]$tunnelEnv['MOREHELM_HUB_URL'])
        $deviceId = if ($tunnelEnv['MOREHELM_DEVICE_ID']) { [string]$tunnelEnv['MOREHELM_DEVICE_ID'] } else { 'not configured' }
        $keyState = if ((Test-Path -LiteralPath $tunnelKeyPath -PathType Leaf) -and ((Get-Item -LiteralPath $tunnelKeyPath).Length -gt 0)) {
            'present (redacted)'
        } else {
            'missing'
        }
        $revokedState = if (Test-Path -LiteralPath $tunnelRevokedPath -PathType Leaf) {
            'YES (tunnel.revoked present - re-pair or rotate key)'
        } else {
            'no'
        }
        $tunnelPid = Test-PidRunning (Join-Path $runDir 'tunnel.pid')
        Write-Host "  tunnel hub:     $hubUrl"
        Write-Host "  tunnel device:  $deviceId"
        Write-Host "  tunnel key:     $keyState"
        Write-Host "  tunnel revoked: $revokedState"
        if ($tunnelPid) { Write-Host "  tunnel pid:     $tunnelPid" }
    }

    $serverTask = Get-ScheduledTaskSummary $ServerTaskName
    if ($serverTask.Installed) {
        Write-Host ("  hub service:    {0}" -f $serverTask.Summary)
    }

    foreach ($logName in @('terminal.log', 'tunnel.log', 'server.log')) {
        $lp = Join-Path $logDir $logName
        if (Test-Path -LiteralPath $lp -PathType Leaf) {
            $sz = Format-ByteCount (Get-Item -LiteralPath $lp).Length
            Write-Host ("  {0,-14}  {1} ({2})" -f $logName, $lp, $sz)
        }
    }
}

function Invoke-DoctorCommand([string]$RootPath) {
    $etcDir = Join-Path $RootPath 'etc'
    $binDir = Join-Path $RootPath 'bin'
    $logDir = Join-Path $RootPath 'logs'
    $keyPath = Join-Path $RootPath 'open-terminal.key'
    $tunnelKeyPath = Join-Path $RootPath 'tunnel.key'
    $tunnelEnvPath = Join-Path $etcDir 'tunnel.env'
    $tunnelRevokedPath = Join-Path $RootPath 'tunnel.revoked'

    $addOk = { param([string]$m) $script:docOk++; Write-Host "[OK]   $m" }
    $addWarn = { param([string]$m) $script:docWarn++; Write-Host "[WARN] $m" }
    $addFail = { param([string]$m) $script:docFail++; Write-Host "[FAIL] $m" }
    $script:docOk = 0; $script:docWarn = 0; $script:docFail = 0

    Write-Host 'MoreHelm Node Doctor (secrets redacted)'
    Write-Host "  prefix: $RootPath"
    Write-Host ''

    if (Test-Path -LiteralPath $RootPath -PathType Container) {
        & $addOk "prefix directory exists: $RootPath"
    } else {
        & $addFail "prefix directory missing: $RootPath"
    }

    if ((Test-Path -LiteralPath $keyPath -PathType Leaf) -and ((Get-Item -LiteralPath $keyPath).Length -gt 0)) {
        & $addOk 'open-terminal.key is present (redacted)'
    } else {
        & $addFail "open-terminal.key missing or empty at $keyPath"
    }

    $otPointer = Join-Path $RootPath 'open-terminal-path.txt'
    if (Test-Path -LiteralPath $otPointer -PathType Leaf) {
        $otExe = ("$(Get-Content -LiteralPath $otPointer -TotalCount 1)").Trim()
        if ($otExe -and (Test-Path -LiteralPath $otExe -PathType Leaf)) {
            & $addOk "open-terminal executable exists: $otExe"
        } else {
            & $addFail "open-terminal executable recorded in open-terminal-path.txt not found"
        }
    } else {
        & $addWarn "open-terminal-path.txt not found under $RootPath"
    }

    $taskInfo = Get-ScheduledTaskSummary $TerminalTaskName
    if ($taskInfo.Installed -and $taskInfo.Running) {
        & $addOk "service active: $($taskInfo.Summary)"
    } elseif ($taskInfo.Installed) {
        & $addWarn "service installed but not running: $($taskInfo.Summary)"
    } else {
        & $addWarn "service not registered: $($taskInfo.Summary)"
    }

    $port = Get-NodeTerminalPort $RootPath
    $health = Test-OpenTerminalHealth '127.0.0.1' $port
    if ($health.Ok) {
        & $addOk "Open Terminal health: $($health.Summary)"
    } else {
        & $addWarn "Open Terminal health: $($health.Summary)"
    }

    if ((Test-Path -LiteralPath $tunnelEnvPath -PathType Leaf) -or (Test-Path -LiteralPath $tunnelKeyPath -PathType Leaf)) {
        if (Test-Path -LiteralPath $tunnelRevokedPath -PathType Leaf) {
            & $addFail 'tunnel.revoked marker present - tunnel is permanently stopped until re-paired or rotated'
        } else {
            & $addOk 'tunnel.revoked marker absent'
        }
        if ((Test-Path -LiteralPath $tunnelKeyPath -PathType Leaf) -and ((Get-Item -LiteralPath $tunnelKeyPath).Length -gt 0)) {
            & $addOk 'tunnel.key is present (redacted)'
        } else {
            & $addFail "tunnel.key missing or empty at $tunnelKeyPath"
        }
        if (Test-Path -LiteralPath $tunnelEnvPath -PathType Leaf) {
            $tEnv = Read-NodeEnvFile $tunnelEnvPath
            if ($tEnv['MOREHELM_HUB_URL'] -and $tEnv['MOREHELM_DEVICE_ID']) {
                & $addOk ("tunnel.env configured: hub={0}, deviceId={1}" -f (Get-SanitizedUrl ([string]$tEnv['MOREHELM_HUB_URL'])), $tEnv['MOREHELM_DEVICE_ID'])
            } else {
                & $addFail "tunnel.env missing MOREHELM_HUB_URL or MOREHELM_DEVICE_ID"
            }
            if ($tEnv['CF_ACCESS_CLIENT_ID'] -or $tEnv['CF_ACCESS_CLIENT_SECRET']) {
                if ($tEnv['CF_ACCESS_CLIENT_ID'] -and $tEnv['CF_ACCESS_CLIENT_SECRET']) {
                    & $addOk 'Cloudflare Access service token configured (redacted)'
                } else {
                    & $addWarn 'Cloudflare Access service token partially configured (redacted)'
                }
            }
        } else {
            & $addFail "tunnel.env missing at $tunnelEnvPath"
        }
        $tunnelScript = Join-Path $binDir 'node-tunnel.mjs'
        if (Test-Path -LiteralPath $tunnelScript -PathType Leaf) {
            & $addOk "outbound tunnel client present: $tunnelScript"
        } else {
            & $addFail "outbound tunnel client missing: $tunnelScript"
        }
    }

    if (Test-Path -LiteralPath $logDir -PathType Container) {
        foreach ($logName in @('terminal.log', 'tunnel.log', 'server.log')) {
            $lp = Join-Path $logDir $logName
            if (Test-Path -LiteralPath $lp -PathType Leaf) {
                $backups = 0
                foreach ($idx in @(1, 2, 3)) {
                    if (Test-Path -LiteralPath "$lp.$idx" -PathType Leaf) { $backups++ }
                }
                $sz = Format-ByteCount (Get-Item -LiteralPath $lp).Length
                & $addOk "log ${logName}: $sz (rotated backups: $backups)"
            }
        }
    } else {
        & $addWarn "log directory missing: $logDir"
    }

    Write-Host ''
    Write-Host ("doctor summary: {0} ok, {1} warn, {2} fail" -f $script:docOk, $script:docWarn, $script:docFail)
    if ($script:docFail -gt 0) { exit 1 }
    exit 0
}

function Invoke-LogsCommand([string]$RootPath, [int]$LineCount, [switch]$FollowStream, [string]$LogTarget) {
    $logDir = Join-Path $RootPath 'logs'
    $candidates = @()
    switch ($LogTarget) {
        'open-terminal' { $candidates += (Join-Path $logDir 'terminal.log') }
        'terminal'      { $candidates += (Join-Path $logDir 'terminal.log') }
        'tunnel'        { $candidates += (Join-Path $logDir 'tunnel.log') }
        'server'        { $candidates += (Join-Path $logDir 'server.log') }
        default {
            foreach ($name in @('terminal.log', 'tunnel.log', 'server.log')) {
                $p = Join-Path $logDir $name
                if (Test-Path -LiteralPath $p -PathType Leaf) { $candidates += $p }
            }
        }
    }
    $existing = @($candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($existing.Count -eq 0) {
        Write-Host "No log files found under $logDir"
        return
    }
    if ($FollowStream) {
        Get-Content -LiteralPath $existing[0] -Tail $LineCount -Wait
        return
    }
    foreach ($file in $existing) {
        if ($existing.Count -gt 1) { Write-Host "==> $file <==" }
        Get-Content -LiteralPath $file -Tail $LineCount
    }
}

function Invoke-RestartCommand([string]$RootPath, [switch]$PlanOnly) {
    if ($PlanOnly) {
        Write-Host "[dry-run] Stop-ScheduledTask -TaskName '$TerminalTaskName'; Start-ScheduledTask -TaskName '$TerminalTaskName'"
        return
    }
    $userStopped = Join-Path $RootPath 'run\terminal.user-stopped'
    Remove-Item -LiteralPath $userStopped -Force -ErrorAction SilentlyContinue
    try { Stop-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue } catch { }
    Start-Sleep -Milliseconds 800
    Start-ScheduledTask -TaskName $TerminalTaskName
    Write-Host "Restarted '$TerminalTaskName'"
}

$resolvedPrefix = Resolve-NodePrefix $Prefix
switch ($Command.ToLowerInvariant()) {
    'status'  { Invoke-StatusCommand $resolvedPrefix }
    'doctor'  { Invoke-DoctorCommand $resolvedPrefix }
    'logs'    { Invoke-LogsCommand -RootPath $resolvedPrefix -LineCount $Lines -FollowStream:$Follow -LogTarget $Target }
    'restart' { Invoke-RestartCommand -RootPath $resolvedPrefix -PlanOnly:$DryRun }
    'help'    { Show-NodeCliUsage }
    '-h'      { Show-NodeCliUsage }
    '--help'  { Show-NodeCliUsage }
    default   { throw "Unknown command: $Command (try 'help')" }
}
