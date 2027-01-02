#Requires -Version 5.1
<#
.SYNOPSIS
    Logon-scheduled launcher for MoreHelm (called by install.ps1).

.DESCRIPTION
    Registered by scripts\install\install.ps1 as the action of the per-user
    Scheduled Tasks "MoreHelm Server" and "MoreHelm Open Terminal". It is
    not meant to be run by hand (you can, though: -Role server|terminal).

    For -Role server it parses <root>\etc\hub.env without executing it and
    imports its values into the child process. The installer gives that file a
    current-user-only ACL and persists INSTANCE_SECRET_KEY, the optional
    first-run MOREHELM_SETUP_TOKEN, PUBLIC_URL, auth/local-terminal defaults,
    database/web paths and any operator-added OIDC settings. Loopback defaults:

        DATABASE_URL = pglite:///<root>/data   (file-backed embedded PGlite)
        HOST         = 127.0.0.1
        PORT         = -ServerPort (default 8787; hub.env takes precedence)
        PUBLIC_URL   = http://127.0.0.1:<ServerPort>
        WEB_DIST     = <root>\src\apps\web\dist

    Secrets and PUBLIC_URL are never stored in Scheduled Task command lines;
    launcher diagnostics never include env values or database URLs. For -Role
    terminal it starts Open Terminal (default 127.0.0.1:18080) with the API key
    from <root>\open-terminal.key, handed to the child process as the
    OPEN_TERMINAL_API_KEY environment variable. That key is not in the task
    definition, the process command line, or launcher logs.

    Logs: <root>\logs\server.log / server.error.log (or terminal.*). On every
    start the previous files are moved to *.previous, so a crash log survives
    one restart. A <root>\run\<role>.pid file lets the installer stop a child
    process if Task Scheduler terminates only this wrapper.

    Exit codes mirror the child process so Task Scheduler can restart the task
    on failure (the installer configures three one-minute retries).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('server', 'terminal')]
    [string]$Role,

    [string]$Root = '',

    [ValidateRange(1, 65535)]
    [int]$ServerPort = 8787,

    [ValidateRange(1, 65535)]
    [int]$TerminalPort = 18080,

    [string]$TerminalBind = '127.0.0.1'
)

$ErrorActionPreference = 'Stop'

# Node writes UTF-8; decode native output as UTF-8 so logs stay readable.
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
    # No usable console (some service contexts); logging to files still works.
}

# Launcher diagnostics also go to <root>\logs\<role>.launcher.log: the task
# window is hidden, so console output would otherwise be lost. Append-only.
$script:launcherLogPath = ''

function Write-TaskLog([string]$Message) {
    $line = ("[{0}] {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message)
    Write-Host $line
    if ($script:launcherLogPath) {
        [void](Invoke-BoundedLogRotation -Path $script:launcherLogPath)
        Add-Content -LiteralPath $script:launcherLogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    }
}

function Find-NodeExecutable([string]$RootPath) {
    $candidates = @()
    $pointer = Join-Path $RootPath 'node-path.txt'
    if (Test-Path -LiteralPath $pointer) {
        $candidates += ("$(Get-Content -LiteralPath $pointer -TotalCount 1)").Trim()
    }
    $candidates += (Join-Path $RootPath 'node\node.exe')
    $fromPath = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($fromPath -and $fromPath.Source) { $candidates += $fromPath.Source }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function Find-OpenTerminalExecutable([string]$RootPath) {
    $candidates = @()
    $pointer = Join-Path $RootPath 'open-terminal-path.txt'
    if (Test-Path -LiteralPath $pointer) {
        $candidates += ("$(Get-Content -LiteralPath $pointer -TotalCount 1)").Trim()
    }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.local\bin\open-terminal.exe') }
    $fromPath = Get-Command open-terminal.exe -ErrorAction SilentlyContinue
    if ($fromPath -and $fromPath.Source) { $candidates += $fromPath.Source }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function Find-NodeTunnelScript([string]$RootPath) {
    $candidates = @(
        (Join-Path $RootPath 'bin\node-tunnel.mjs'),
        (Join-Path $RootPath 'src\scripts\install\node-tunnel.mjs'),
        (Join-Path $RootPath 'src\morehelm\scripts\install\node-tunnel.mjs')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    return $null
}

function Start-TunnelSupervisorChild {
    param(
        [string]$RootPath,
        [int]$Port
    )
    $tunnelKeyPath = Join-Path $RootPath 'tunnel.key'
    $tunnelEnvPath = Join-Path $RootPath 'etc\tunnel.env'
    $tunnelRevokedPath = Join-Path $RootPath 'tunnel.revoked'
    if (-not (Test-Path -LiteralPath $tunnelKeyPath -PathType Leaf) -or -not (Test-Path -LiteralPath $tunnelEnvPath -PathType Leaf)) {
        return $null
    }
    if (Test-Path -LiteralPath $tunnelRevokedPath -PathType Leaf) {
        Write-TaskLog 'outbound tunnel revoked marker present (tunnel.revoked) - leaving stopped'
        return @{
            Process = $null
            PidPath = (Join-Path (Join-Path $RootPath 'run') 'tunnel.pid')
            RevokedMarkerPath = $tunnelRevokedPath
            RootPath = $RootPath
            Port = $Port
            StartedAt = (Get-Date)
            ConsecutiveFailures = 0
            NextRestartAt = $null
            Revoked = $true
        }
    }
    $nodeExe = Find-NodeExecutable $RootPath
    $tunnelScript = Find-NodeTunnelScript $RootPath
    if (-not $nodeExe -or -not $tunnelScript) {
        Write-TaskLog 'tunnel.key and etc\tunnel.env exist, but node.exe or node-tunnel.mjs was not found; skipping outbound tunnel client'
        return $null
    }
    $logDir = Join-Path $RootPath 'logs'
    $runDir = Join-Path $RootPath 'run'
    $outLog = Join-Path $logDir 'tunnel.log'
    $errLog = Join-Path $logDir 'tunnel.error.log'
    $pidPath = Join-Path $runDir 'tunnel.pid'
    Move-PreviousLog $outLog
    Move-PreviousLog $errLog

    # Pass secret file paths via process env only - never on CLI arguments.
    $env:MOREHELM_TUNNEL_ENV_FILE = $tunnelEnvPath
    $env:MOREHELM_TUNNEL_KEY_FILE = $tunnelKeyPath
    $env:MOREHELM_TUNNEL_REVOKED_FILE = $tunnelRevokedPath
    $env:MOREHELM_OPEN_TERMINAL_KEY_FILE = (Join-Path $RootPath 'open-terminal.key')
    $env:MOREHELM_OPEN_TERMINAL_PORT = "$Port"

    $argLine = '"{0}"' -f $tunnelScript
    Write-TaskLog ("starting outbound tunnel client ({0})" -f $tunnelScript)
    $proc = Start-Process `
        -FilePath $nodeExe `
        -ArgumentList $argLine `
        -WorkingDirectory $RootPath `
        -NoNewWindow `
        -PassThru `
        -RedirectStandardOutput $outLog `
        -RedirectStandardError $errLog
    # Access Handle while open so Windows PowerShell 5.1 populates ExitCode on exit.
    try { $null = $proc.Handle } catch { }
    try { Set-Content -LiteralPath $pidPath -Value "$($proc.Id)" -Encoding ASCII } catch { }
    return @{
        Process = $proc
        PidPath = $pidPath
        RevokedMarkerPath = $tunnelRevokedPath
        RootPath = $RootPath
        Port = $Port
        StartedAt = (Get-Date)
        ConsecutiveFailures = 0
        NextRestartAt = $null
        Revoked = $false
    }
}

function Step-TunnelSupervisorState($State) {
    if ($null -eq $State -or $State.Revoked) { return }
    $proc = $State.Process
    if ($null -ne $proc) {
        if (-not $proc.HasExited) { return }
        $exitCode = $proc.ExitCode
        if ($null -eq $exitCode) { $exitCode = 1 }
        Remove-Item -LiteralPath $State.PidPath -Force -ErrorAction SilentlyContinue
        $State.Process = $null
        if ($State.RevokedMarkerPath -and (Test-Path -LiteralPath $State.RevokedMarkerPath -PathType Leaf)) {
            $State.Revoked = $true
            Write-TaskLog 'outbound tunnel client permanently revoked (tunnel.revoked present) - leaving stopped'
            return
        }
        $uptime = ((Get-Date) - $State.StartedAt).TotalSeconds
        if ($uptime -ge 60) { $State.ConsecutiveFailures = 1 } else { $State.ConsecutiveFailures++ }
        $delay = Get-TerminalRestartDelaySeconds -ConsecutiveFailures $State.ConsecutiveFailures
        $State.NextRestartAt = (Get-Date).AddSeconds($delay)
        Write-TaskLog ("outbound tunnel client exited with code {0}; restarting in {1}s" -f $exitCode, $delay)
        return
    }
    if ($null -ne $State.NextRestartAt -and (Get-Date) -ge $State.NextRestartAt) {
        $State.NextRestartAt = $null
        $restarted = Start-TunnelSupervisorChild -RootPath $State.RootPath -Port $State.Port
        if ($restarted) {
            if ($restarted.Revoked) {
                $State.Revoked = $true
                return
            }
            $State.Process = $restarted.Process
            $State.StartedAt = $restarted.StartedAt
        } else {
            $State.ConsecutiveFailures++
            $delay = Get-TerminalRestartDelaySeconds -ConsecutiveFailures $State.ConsecutiveFailures
            $State.NextRestartAt = (Get-Date).AddSeconds($delay)
            Write-TaskLog ("outbound tunnel client restart returned null; retrying in {0}s" -f $delay)
        }
    }
}

function Stop-TunnelSupervisorState($State) {
    if ($null -eq $State) { return }
    if ($State.Process -and -not $State.Process.HasExited) {
        Stop-ProcessTree -ProcessId $State.Process.Id
    }
    if ($State.PidPath) {
        Remove-Item -LiteralPath $State.PidPath -Force -ErrorAction SilentlyContinue
    }
    $State.Process = $null
}

# Parse the ACL-protected env file as data. Never dot-source it or invoke any
# part of a value. No key or value is written to launcher diagnostics.
function ConvertFrom-TaskEnvValue([string]$Raw) {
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
                if ($i -ge $Raw.Length) { throw 'Invalid trailing escape in hub.env.' }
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
                if ($i -ge $Raw.Length) { throw 'Invalid trailing escape in hub.env.' }
                $decoded += $Raw[$i]
            } elseif ([char]::IsWhiteSpace($ch)) {
                throw 'Unquoted whitespace in hub.env is not supported.'
            } else {
                $decoded += $ch
            }
        }
    }
    if ($quote -ne [char]0) { throw 'Unclosed quote in hub.env.' }
    $script:DecodedTaskEnvValue = $decoded
}

function Import-HubEnvironment([string]$RootPath) {
    $path = Join-Path $RootPath 'etc\hub.env'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
    foreach ($line in [IO.File]::ReadLines($path)) {
        $match = [regex]::Match($line, '^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
        if (-not $match.Success) { continue }
        $key = $match.Groups[2].Value
        try {
            ConvertFrom-TaskEnvValue $match.Groups[3].Value
        } catch {
            throw "Invalid quoting for $key in hub.env; the value was not logged."
        }
        [Environment]::SetEnvironmentVariable($key, $script:DecodedTaskEnvValue, 'Process')
    }
    Write-TaskLog "loaded hub environment from $path (values not logged)"
}

# Bounded size-based log rotation (default: rotate when > 10 MiB, keep .1/.2/.3).
# Symlink / ReparsePoint safe so log rotation never follows or clobbers links.
function Invoke-BoundedLogRotation {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [long]$MaxBytes = 10485760,
        [int]$MaxBackups = 3
    )
    if (-not $PSBoundParameters.ContainsKey('MaxBytes') -and -not [string]::IsNullOrWhiteSpace($env:MOREHELM_LOG_MAX_BYTES)) {
        $parsedMax = 0L
        if ([long]::TryParse($env:MOREHELM_LOG_MAX_BYTES.Trim(), [ref]$parsedMax) -and $parsedMax -gt 0) {
            $MaxBytes = $parsedMax
        }
    }
    if (-not $PSBoundParameters.ContainsKey('MaxBackups') -and -not [string]::IsNullOrWhiteSpace($env:MOREHELM_LOG_MAX_BACKUPS)) {
        $parsedBackups = 0
        if ([int]::TryParse($env:MOREHELM_LOG_MAX_BACKUPS.Trim(), [ref]$parsedBackups) -and $parsedBackups -ge 1) {
            $MaxBackups = $parsedBackups
        }
    }
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item -or $item.PSIsContainer) { return $false }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    if ($item.Length -le $MaxBytes) { return $false }

    for ($idx = $MaxBackups; $idx -ge 1; $idx--) {
        $slot = "$Path.$idx"
        if (Test-Path -LiteralPath $slot) {
            $slotItem = Get-Item -LiteralPath $slot -Force -ErrorAction SilentlyContinue
            if ($null -ne $slotItem -and ($slotItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                return $false
            }
        }
    }

    $oldest = "$Path.$MaxBackups"
    if (Test-Path -LiteralPath $oldest) {
        Remove-Item -LiteralPath $oldest -Force -ErrorAction SilentlyContinue
    }
    for ($idx = $MaxBackups - 1; $idx -ge 1; $idx--) {
        $src = "$Path.$idx"
        $dst = "$Path.$($idx + 1)"
        if (Test-Path -LiteralPath $src) {
            Move-Item -LiteralPath $src -Destination $dst -Force -ErrorAction SilentlyContinue
        }
    }
    Move-Item -LiteralPath $Path -Destination "$Path.1" -Force -ErrorAction SilentlyContinue
    return $true
}

# Rotate oversized logs into .1/.2/.3 first; otherwise preserve one previous run
# because Start-Process truncates its redirect targets on launch.
function Move-PreviousLog([string]$Path) {
    if (Invoke-BoundedLogRotation -Path $Path) { return }
    if (Test-Path -LiteralPath $Path) {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        if ($null -eq $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        $prev = "$Path.previous"
        if (Test-Path -LiteralPath $prev) {
            $prevItem = Get-Item -LiteralPath $prev -Force -ErrorAction SilentlyContinue
            if ($null -ne $prevItem -and ($prevItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        }
        Move-Item -LiteralPath $Path -Destination $prev -Force -ErrorAction SilentlyContinue
    }
}

# Read Windows taskbar theme (0 = dark taskbar, 1 = light taskbar).
# Defaults to dark ($false) so the tray icon stays crisp white when unreadable.
function Test-WindowsLightTaskbar {
    try {
        $keyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
        $props = Get-ItemProperty -LiteralPath $keyPath -Name 'SystemUsesLightTheme' -ErrorAction SilentlyContinue
        if ($null -ne $props -and $null -ne $props.SystemUsesLightTheme) {
            return ([int]$props.SystemUsesLightTheme -eq 1)
        }
    } catch { }
    return $false
}

# Build a crisp 32x32 monochrome terminal tray icon (>_) as an uncompressed
# 32-bit BGRA DIB ICO in memory (works on Windows PowerShell 5.1 / .NET 4.x
# without PNG-in-ICO quirks, C# compilation, or unmanaged HICON handles).
function New-OpenTerminalTrayIcon {
    param(
        [bool]$LightTaskbar = $false
    )
    $size = 32
    $bitmap = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = $null
    $pen = $null
    $icoStream = $null
    try {
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.Clear([System.Drawing.Color]::Transparent)
        $fg = if ($LightTaskbar) {
            [System.Drawing.Color]::FromArgb(255, 22, 22, 22)
        } else {
            [System.Drawing.Color]::FromArgb(255, 255, 255, 255)
        }
        $pen = New-Object System.Drawing.Pen($fg, 2.5)
        $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Miter
        # Crisp 0px terminal frame and >_ prompt glyph.
        $graphics.DrawRectangle($pen, 3, 5, 25, 21)
        $graphics.DrawLine($pen, 8, 11, 14, 15)
        $graphics.DrawLine($pen, 14, 15, 8, 20)
        $graphics.DrawLine($pen, 16, 20, 24, 20)

        $xorBytes = New-Object byte[] ($size * $size * 4)
        $andRowBytes = 4
        $andBytes = New-Object byte[] ($size * $andRowBytes)
        $xorOffset = 0
        for ($y = $size - 1; $y -ge 0; $y--) {
            $andRowStart = ($size - 1 - $y) * $andRowBytes
            for ($x = 0; $x -lt $size; $x++) {
                $px = $bitmap.GetPixel($x, $y)
                $xorBytes[$xorOffset] = $px.B
                $xorBytes[$xorOffset + 1] = $px.G
                $xorBytes[$xorOffset + 2] = $px.R
                $xorBytes[$xorOffset + 3] = $px.A
                $xorOffset += 4
                if ($px.A -eq 0) {
                    $byteIndex = $andRowStart + ($x -shr 3)
                    $bitMask = [byte](1 -shl (7 - ($x -band 7)))
                    $andBytes[$byteIndex] = [byte]($andBytes[$byteIndex] -bor $bitMask)
                }
            }
        }

        $imageSize = [uint32]($xorBytes.Length + $andBytes.Length)
        $dibSize = [uint32](40 + $imageSize)
        $icoStream = New-Object System.IO.MemoryStream
        # ICONDIR (6 bytes) + ICONDIRENTRY prefix (8 bytes)
        $icoHeader = [byte[]]@(
            0, 0, 1, 0, 1, 0,
            32, 32, 0, 0, 1, 0, 32, 0
        )
        $dibSizeBytes = [BitConverter]::GetBytes($dibSize)
        $offsetBytes = [BitConverter]::GetBytes([uint32]22)
        # 40-byte BITMAPINFOHEADER: size=40, width=32, height=64 (XOR+AND),
        # planes=1, bitCount=32, compression=0 (BI_RGB), sizeImage=xor+and, tail=0.
        $dibHeader = [byte[]]@(
            40, 0, 0, 0,
            32, 0, 0, 0,
            64, 0, 0, 0,
            1, 0, 32, 0,
            0, 0, 0, 0
        )
        $imageSizeBytes = [BitConverter]::GetBytes($imageSize)
        $dibTail = New-Object byte[] 16

        $icoStream.Write($icoHeader, 0, $icoHeader.Length)
        $icoStream.Write($dibSizeBytes, 0, 4)
        $icoStream.Write($offsetBytes, 0, 4)
        $icoStream.Write($dibHeader, 0, $dibHeader.Length)
        $icoStream.Write($imageSizeBytes, 0, 4)
        $icoStream.Write($dibTail, 0, $dibTail.Length)
        $icoStream.Write($xorBytes, 0, $xorBytes.Length)
        $icoStream.Write($andBytes, 0, $andBytes.Length)
        $icoStream.Position = 0
        return (New-Object System.Drawing.Icon($icoStream))
    } finally {
        if ($null -ne $icoStream) { $icoStream.Dispose() }
        if ($null -ne $pen) { $pen.Dispose() }
        if ($null -ne $graphics) { $graphics.Dispose() }
        $bitmap.Dispose()
    }
}

# Stop the child process and any descendants (uv's open-terminal.exe spawns python.exe).
function Stop-ProcessTree([int]$ProcessId) {
    if ($ProcessId -le 0) { return }
    try {
        $taskkill = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\taskkill.exe' } else { '' }
        if (-not $taskkill -or -not (Test-Path -LiteralPath $taskkill -PathType Leaf)) {
            $taskkill = 'taskkill.exe'
        }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $taskkill
        $psi.Arguments = ("/PID {0} /T /F" -f $ProcessId)
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $killer = [System.Diagnostics.Process]::Start($psi)
        if ($killer) {
            try { [void]$killer.WaitForExit(5000) } finally { $killer.Dispose() }
        }
    } catch { }
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
}

# Classify whether the current Windows process is inside a logged-in interactive
# desktop session (Session 1+ with UserInteractive=$true) rather than isolated
# Session 0 (where Windows blocks screen capture and GUI input for Computer Use).
function Get-DesktopSessionContext {
    param(
        [int]$SessionId = -1,
        [bool]$UserInteractive = $false,
        [string]$SessionName = ''
    )
    if (-not $PSBoundParameters.ContainsKey('SessionId') -or $SessionId -lt 0) {
        try {
            $SessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        } catch {
            $SessionId = -1
        }
    }
    if (-not $PSBoundParameters.ContainsKey('UserInteractive')) {
        $UserInteractive = [bool][Environment]::UserInteractive
    }
    if (-not $PSBoundParameters.ContainsKey('SessionName')) {
        $SessionName = "$env:SESSIONNAME"
    }
    $cleanName = $SessionName.Trim()
    $isSession0 = ($SessionId -eq 0)
    $interactiveDesktop = (-not $isSession0) -and [bool]$UserInteractive
    $label = if ($cleanName) { $cleanName } else { 'unknown' }
    $summary = if ($interactiveDesktop) {
        ("interactive desktop session (Session {0}, {1})" -f $SessionId, $label)
    } elseif ($isSession0) {
        ("non-interactive Session 0 ({0})" -f $label)
    } else {
        ("non-interactive session (Session {0}, UserInteractive={1})" -f $SessionId, $UserInteractive)
    }
    $warning = if ($interactiveDesktop) {
        $null
    } else {
        ("Open Terminal started in {0}. Windows blocks live screen capture and GUI input in Session 0 or non-interactive sessions; keep Scheduled Task 'MoreHelm Open Terminal' set to LogonType Interactive ('Run only when user is logged on') and launch it from a signed-in desktop session." -f $summary)
    }
    return @{
        SessionId = $SessionId
        UserInteractive = [bool]$UserInteractive
        SessionName = $cleanName
        IsSession0 = $isSession0
        InteractiveDesktop = $interactiveDesktop
        Summary = $summary
        Warning = $warning
    }
}

# Verify a Scheduled Task principal uses interactive user logon (never S4U,
# ServiceAccount, Password, or SYSTEM/service accounts that land in Session 0).
function Test-InteractiveTaskPrincipal {
    param(
        [string]$LogonType = '',
        [string]$UserId = ''
    )
    $cleanLogon = "$LogonType".Trim()
    $cleanUser = "$UserId".Trim()
    $isServiceIdentity = ($cleanUser -match '(?i)(^|\\)(SYSTEM|LOCAL SERVICE|NETWORK SERVICE)$')
    # Win32 TASK_LOGON_TYPE: 3 = InteractiveToken, 6 = InteractiveTokenOrPassword
    # (5 is ServiceAccount / Session 0 and must NOT be treated as interactive).
    $isInteractiveLogon = ($cleanLogon -in @('Interactive', 'InteractiveOrPassword', '3', '6'))
    $interactive = $isInteractiveLogon -and (-not $isServiceIdentity)
    $warning = if ($interactive) {
        $null
    } else {
        ("Scheduled Task principal uses LogonType='{0}', UserId='{1}', which runs in non-interactive Session 0 where Windows blocks Computer Use / Live Desktop capture. Re-register with LogonType Interactive under your signed-in user account." -f $cleanLogon, $cleanUser)
    }
    return @{
        Interactive = $interactive
        LogonType = $cleanLogon
        UserId = $cleanUser
        Warning = $warning
    }
}

$script:TrayState = $null
$script:LastLoggedProcessStoppedByUser = $false

# Return $true when $BindHost is loopback/wildcard/hostname or is currently
# assigned to an active local network interface (such as Tailscale after boot).
function Test-LocalBindAddressReady([string]$BindHost) {
    $trimmed = "$BindHost".Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { return $true }
    if ($trimmed -in @('127.0.0.1', '::1', 'localhost', '0.0.0.0', '::', '*')) {
        return $true
    }
    $targetIp = $null
    if (-not [System.Net.IPAddress]::TryParse($trimmed, [ref]$targetIp)) {
        return $true
    }
    try {
        foreach ($nic in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) {
                continue
            }
            foreach ($uni in $nic.GetIPProperties().UnicastAddresses) {
                if ($uni.Address -and $uni.Address.Equals($targetIp)) {
                    return $true
                }
            }
        }
    } catch {
        return $true
    }
    return $false
}

# Return $true when either a one-shot stop signal or a persistent user-stop
# marker is present so transient stop files are never missed during waits.
function Test-TerminalStopRequested {
    param(
        [string]$StopSignalPath = '',
        [string]$UserStoppedPath = ''
    )
    if ($StopSignalPath -and (Test-Path -LiteralPath $StopSignalPath)) { return $true }
    if ($UserStoppedPath -and (Test-Path -LiteralPath $UserStoppedPath)) { return $true }
    return $false
}

# Wait until a configured non-loopback bind IP (e.g. Tailscale IPv4) is ready
# before launching Open Terminal. Returns $false if a stop signal was written.
function Wait-ForBindAddress {
    param(
        [string]$BindHost,
        [string]$StopSignalPath = '',
        [string]$UserStoppedPath = '',
        [int]$MaxWaitSeconds = 180,
        [int]$PollMilliseconds = 500
    )
    if (Test-TerminalStopRequested -StopSignalPath $StopSignalPath -UserStoppedPath $UserStoppedPath) {
        return $false
    }
    if (Test-LocalBindAddressReady $BindHost) { return $true }
    Write-TaskLog ("waiting for bind address {0} to come up (for example, Tailscale after logon or wake)..." -f $BindHost)
    $deadline = (Get-Date).AddSeconds($MaxWaitSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-TerminalStopRequested -StopSignalPath $StopSignalPath -UserStoppedPath $UserStoppedPath) {
            return $false
        }
        Start-Sleep -Milliseconds $PollMilliseconds
        if (Test-LocalBindAddressReady $BindHost) {
            Write-TaskLog ("bind address {0} is now ready" -f $BindHost)
            return $true
        }
    }
    Write-TaskLog ("bind address {0} was still unavailable after {1}s; attempting launch anyway" -f $BindHost, $MaxWaitSeconds)
    return $true
}

# Bounded exponential backoff (seconds) between unexpected Open Terminal exits.
function Get-TerminalRestartDelaySeconds {
    param(
        [int]$ConsecutiveFailures = 1
    )
    switch ($ConsecutiveFailures) {
        { $_ -le 1 } { return 2 }
        2 { return 5 }
        3 { return 10 }
        4 { return 20 }
        default { return 30 }
    }
}

function Start-LoggedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string]$ArgumentLine,
        [Parameter(Mandatory = $true)][string]$OutLog,
        [Parameter(Mandatory = $true)][string]$ErrLog,
        [Parameter(Mandatory = $true)][string]$PidPath,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [switch]$EnableTray,
        [string]$TrayStatus = '',
        [string]$TunnelRootPath = '',
        [int]$TunnelPort = 18080
    )
    $script:LastLoggedProcessStoppedByUser = $false
    $stopSignalPath = Join-Path (Split-Path -Parent $PidPath) 'terminal.stop'
    $userStoppedPath = Join-Path (Split-Path -Parent $PidPath) 'terminal.user-stopped'
    if ($EnableTray -and (Test-TerminalStopRequested -StopSignalPath $stopSignalPath -UserStoppedPath $userStoppedPath)) {
        $script:LastLoggedProcessStoppedByUser = $true
        Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
        Write-TaskLog 'Open Terminal stop signal or user-stopped marker present before launch (exiting 0)'
        return 0
    }
    $process = Start-Process `
        -FilePath $Executable `
        -ArgumentList $ArgumentLine `
        -WorkingDirectory $WorkingDirectory `
        -NoNewWindow `
        -PassThru `
        -RedirectStandardOutput $OutLog `
        -RedirectStandardError $ErrLog
    # Windows PowerShell 5.1 returns $null for $process.ExitCode unless
    # $process.Handle is accessed while the child handle is still open.
    try { $null = $process.Handle } catch { }
    $tunnelState = $null
    $stoppedByUser = $false
    try {
        Set-Content -LiteralPath $PidPath -Value "$($process.Id)" -Encoding ASCII
        if ($EnableTray -and -not [string]::IsNullOrWhiteSpace($TunnelRootPath)) {
            $tunnelState = Start-TunnelSupervisorChild -RootPath $TunnelRootPath -Port $TunnelPort
        }

        $sessionCtx = Get-DesktopSessionContext
        $trayLoaded = $false
        if ($EnableTray -and $sessionCtx.InteractiveDesktop -and ([Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)) {
            try {
                Add-Type -AssemblyName System.Windows.Forms
                Add-Type -AssemblyName System.Drawing
                $trayLoaded = $true
            } catch {
                Write-TaskLog ("tray icon unavailable in this session ({0}); running without tray icon" -f $_.Exception.Message)
            }
        }

        if ($trayLoaded) {
            $notifyIcon = $null
            $menu = $null
            $timer = $null
            $appContext = $null
            try {
                $isLight = Test-WindowsLightTaskbar
                $iconObj = New-OpenTerminalTrayIcon -LightTaskbar $isLight
                $script:TrayState = @{
                    StopRequested = $false
                    Process = $process
                    TunnelState = $tunnelState
                    StopSignalPath = $stopSignalPath
                    UserStoppedPath = $userStoppedPath
                    OutLog = $OutLog
                    LightTaskbar = $isLight
                    TickCount = 0
                    Icon = $iconObj
                    NotifyIcon = $null
                    Timer = $null
                }

                $menu = New-Object System.Windows.Forms.ContextMenuStrip
                $statusText = if ([string]::IsNullOrWhiteSpace($TrayStatus)) { 'MoreHelm Open Terminal - Running' } else { $TrayStatus }
                $statusItem = New-Object System.Windows.Forms.ToolStripMenuItem($statusText)
                $statusItem.Enabled = $false
                [void]$menu.Items.Add($statusItem)
                [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

                $viewLogItem = New-Object System.Windows.Forms.ToolStripMenuItem('View log')
                $viewLogItem.Add_Click({
                    try {
                        if ($script:TrayState -and (Test-Path -LiteralPath $script:TrayState.OutLog)) {
                            Start-Process -FilePath 'notepad.exe' -ArgumentList ('"{0}"' -f $script:TrayState.OutLog)
                        }
                    } catch { }
                })
                [void]$menu.Items.Add($viewLogItem)

                $stopItem = New-Object System.Windows.Forms.ToolStripMenuItem('Stop Open Terminal')
                $stopItem.Add_Click({
                    if ($script:TrayState) {
                        $script:TrayState.StopRequested = $true
                        if ($script:TrayState.UserStoppedPath) {
                            try { Set-Content -LiteralPath $script:TrayState.UserStoppedPath -Value 'stopped' -Encoding ASCII } catch { }
                        }
                        if ($script:TrayState.Timer) { $script:TrayState.Timer.Stop() }
                        if ($script:TrayState.Process -and -not $script:TrayState.Process.HasExited) {
                            Stop-ProcessTree -ProcessId $script:TrayState.Process.Id
                        }
                    }
                    [System.Windows.Forms.Application]::ExitThread()
                })
                [void]$menu.Items.Add($stopItem)

                $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
                $notifyIcon.Icon = $iconObj
                $notifyIcon.Text = 'MoreHelm Open Terminal - Running'
                $notifyIcon.ContextMenuStrip = $menu
                $notifyIcon.Visible = $true
                $script:TrayState.NotifyIcon = $notifyIcon

                $timer = New-Object System.Windows.Forms.Timer
                $timer.Interval = 350
                $timer.Add_Tick({
                    if (-not $script:TrayState) { return }
                    if ($script:TrayState.Process.HasExited) {
                        $script:TrayState.Timer.Stop()
                        [System.Windows.Forms.Application]::ExitThread()
                        return
                    }
                    if ($null -ne $script:TrayState.TunnelState) {
                        Step-TunnelSupervisorState $script:TrayState.TunnelState
                    }
                    if (Test-Path -LiteralPath $script:TrayState.StopSignalPath) {
                        $script:TrayState.StopRequested = $true
                        $script:TrayState.Timer.Stop()
                        Remove-Item -LiteralPath $script:TrayState.StopSignalPath -Force -ErrorAction SilentlyContinue
                        if (-not $script:TrayState.Process.HasExited) {
                            Stop-ProcessTree -ProcessId $script:TrayState.Process.Id
                        }
                        [System.Windows.Forms.Application]::ExitThread()
                        return
                    }
                    $script:TrayState.TickCount++
                    if (($script:TrayState.TickCount % 40) -eq 0) {
                        $nowLight = Test-WindowsLightTaskbar
                        if ($nowLight -ne $script:TrayState.LightTaskbar) {
                            try {
                                $nextIcon = New-OpenTerminalTrayIcon -LightTaskbar $nowLight
                                $oldIcon = $script:TrayState.Icon
                                $script:TrayState.NotifyIcon.Icon = $nextIcon
                                $script:TrayState.Icon = $nextIcon
                                $script:TrayState.LightTaskbar = $nowLight
                                if ($null -ne $oldIcon) { $oldIcon.Dispose() }
                            } catch { }
                        }
                    }
                })
                $script:TrayState.Timer = $timer
                $timer.Start()

                $appContext = New-Object System.Windows.Forms.ApplicationContext
                [System.Windows.Forms.Application]::Run($appContext)
                if ($script:TrayState -and $script:TrayState.StopRequested) {
                    $stoppedByUser = $true
                }
            } finally {
                if ($null -ne $timer) {
                    try { $timer.Stop() } catch { }
                    try { $timer.Dispose() } catch { }
                }
                if ($null -ne $notifyIcon) {
                    try { $notifyIcon.Visible = $false } catch { }
                    try { $notifyIcon.Dispose() } catch { }
                }
                if ($script:TrayState -and $null -ne $script:TrayState.Icon) {
                    try { $script:TrayState.Icon.Dispose() } catch { }
                }
                if ($null -ne $menu) {
                    try { $menu.Dispose() } catch { }
                }
                if ($null -ne $appContext) {
                    try { $appContext.Dispose() } catch { }
                }
                $script:TrayState = $null
            }
        } elseif ($EnableTray) {
            while (-not $process.WaitForExit(500)) {
                if ($null -ne $tunnelState) {
                    Step-TunnelSupervisorState $tunnelState
                }
                if (Test-Path -LiteralPath $stopSignalPath) {
                    $stoppedByUser = $true
                    Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
                    Stop-ProcessTree -ProcessId $process.Id
                    break
                }
            }
        } else {
            $process.WaitForExit()
        }

        if ($stoppedByUser) {
            $script:LastLoggedProcessStoppedByUser = $true
            if (-not $process.HasExited) {
                [void]$process.WaitForExit(3000)
            }
            Write-TaskLog 'Open Terminal stopped cleanly by user request (exiting 0 so Task Scheduler does not restart it)'
            return 0
        }
        try { [void]$process.WaitForExit(3000) } catch { }
        $exitCode = $process.ExitCode
        if ($null -eq $exitCode) { $exitCode = 1 }
        return [int]$exitCode
    } finally {
        Stop-TunnelSupervisorState $tunnelState
        if ($null -ne $process -and -not $process.HasExited) {
            Stop-ProcessTree -ProcessId $process.Id
        }
        Remove-Item -LiteralPath $PidPath -Force -ErrorAction SilentlyContinue
        if ($EnableTray) {
            Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-ServerRole([string]$RootPath, [int]$Port, [string]$LogPath, [string]$ErrorLogPath, [string]$PidPath) {
    # Primary layout is the flattened checkout at <root>\src; fall back to the
    # legacy <root>\src\morehelm layout if present.
    $sourceDir = Join-Path $RootPath 'src'
    $legacyAppDir = Join-Path $sourceDir 'morehelm'
    if (Test-Path -LiteralPath (Join-Path $sourceDir 'apps\server\src\index.ts')) {
        $appDir = $sourceDir
    } elseif (Test-Path -LiteralPath (Join-Path $legacyAppDir 'apps\server\src\index.ts')) {
        $appDir = $legacyAppDir
    } else {
        $appDir = $sourceDir
    }
    $entryPoint = Join-Path $appDir 'apps\server\src\index.ts'
    $tsxCli = Join-Path $appDir 'node_modules\tsx\dist\cli.mjs'

    if (-not (Test-Path -LiteralPath $entryPoint)) {
        throw "MoreHelm source not found at $entryPoint. Re-run scripts\install\install.ps1."
    }
    if (-not (Test-Path -LiteralPath $tsxCli)) {
        throw "tsx is not installed under $appDir\node_modules. Re-run scripts\install\install.ps1 (it runs npm ci)."
    }
    $nodeExe = Find-NodeExecutable $RootPath
    if (-not $nodeExe) {
        throw 'Node.js was not found. Re-run scripts\install\install.ps1.'
    }

    Import-HubEnvironment $RootPath
    if ([string]::IsNullOrWhiteSpace($env:INSTANCE_SECRET_KEY)) {
        throw 'INSTANCE_SECRET_KEY is missing. Re-run scripts\install\install.ps1 to create the protected hub.env.'
    }

    $dataDir = Join-Path $RootPath 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) {
        # Forward slashes keep Windows drive paths valid inside a URL:
        # C:\Users\me\.morehelm\data -> pglite:///C:/Users/me/.morehelm/data
        $env:DATABASE_URL = 'pglite:///' + ($dataDir -replace '\\', '/')
    }
    if ([string]::IsNullOrWhiteSpace($env:HOST)) { $env:HOST = '127.0.0.1' }
    $configuredPort = $Port
    if (-not [string]::IsNullOrWhiteSpace($env:PORT)) {
        $parsedPort = 0
        if (-not [int]::TryParse($env:PORT, [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
            throw 'PORT in hub.env must be between 1 and 65535.'
        }
        $configuredPort = $parsedPort
    }
    $env:PORT = "$configuredPort"
    if ([string]::IsNullOrWhiteSpace($env:PUBLIC_URL)) {
        $env:PUBLIC_URL = "http://127.0.0.1:$configuredPort"
    }
    if ([string]::IsNullOrWhiteSpace($env:NODE_ENV)) { $env:NODE_ENV = 'production' }
    if ([string]::IsNullOrWhiteSpace($env:WEB_DIST)) {
        $env:WEB_DIST = Join-Path $appDir 'apps\web\dist'
    }
    if ([string]::IsNullOrWhiteSpace($env:ALLOW_REGISTRATION)) { $env:ALLOW_REGISTRATION = 'false' }
    if ([string]::IsNullOrWhiteSpace($env:MOREHELM_ALLOW_LOCAL_TERMINAL)) {
        $env:MOREHELM_ALLOW_LOCAL_TERMINAL = '0'
    }
    $nodeDirectory = Split-Path -Parent $nodeExe
    if (-not (@($env:Path -split ';') -contains $nodeDirectory)) {
        $env:Path = "$nodeDirectory;$env:Path"
    }

    # Quote every path: %USERPROFILE% may contain spaces.
    $argumentLine = '"{0}" "{1}"' -f $tsxCli, $entryPoint
    Write-TaskLog ("starting MoreHelm on http://{0}:{1}" -f $env:HOST, $configuredPort)
    $exitCode = Start-LoggedProcess `
        -Executable $nodeExe `
        -ArgumentLine $argumentLine `
        -OutLog $LogPath `
        -ErrLog $ErrorLogPath `
        -PidPath $PidPath `
        -WorkingDirectory $appDir
    Write-TaskLog ("MoreHelm exited with code {0}" -f $exitCode)
    return $exitCode
}

function Resolve-ClaudeExecutable([string]$Candidate) {
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $null }
    $clean = $Candidate.Trim().TrimStart([char]0xFEFF)
    if (-not $clean -or -not (Test-Path -LiteralPath $clean -PathType Leaf)) { return $null }
    if ($clean -notlike '*.cmd' -and $clean -notlike '*.bat') { return $clean }

    $shimDir = Split-Path -Parent $clean
    if ($shimDir) {
        $npmCli = Join-Path $shimDir 'node_modules\@anthropic-ai\claude-code\cli.js'
        if (Test-Path -LiteralPath $npmCli -PathType Leaf) { return $npmCli }
        try {
            $raw = [IO.File]::ReadAllText($clean)
            if ($raw.Length -gt 4096) { $raw = $raw.Substring(0, 4096) }
            $match = [regex]::Match($raw, '(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+?(?:cli\.js|claude\.exe))', 'IgnoreCase')
            if ($match.Success) {
                $rel = $match.Groups[1].Value.Replace('/', '\').TrimStart('\')
                $resolved = Join-Path $shimDir $rel
                if (Test-Path -LiteralPath $resolved -PathType Leaf) { return $resolved }
            }
        } catch {
            # Ignore unreadable shim and continue to native fallback.
        }
    }
    if ($env:USERPROFILE) {
        $nativeExe = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
        if (Test-Path -LiteralPath $nativeExe -PathType Leaf) { return $nativeExe }
    }
    return $null
}

function Find-GitBashExecutable {
    $candidates = @()
    $gitCmd = Get-Command 'git' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($gitCmd -and $gitCmd.Source) {
        $gitDir = Split-Path -Parent $gitCmd.Source
        $gitRoot = if ($gitDir) { Split-Path -Parent $gitDir } else { $null }
        if ($gitRoot) {
            $candidates += (Join-Path $gitRoot 'bin\bash.exe')
            $candidates += (Join-Path $gitRoot 'usr\bin\bash.exe')
        }
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Git\bin\bash.exe')
        $candidates += (Join-Path $env:ProgramFiles 'Git\usr\bin\bash.exe')
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe')
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    return $null
}

function Invoke-TerminalRole([string]$RootPath, [int]$Port, [string]$BindHost, [string]$LogPath, [string]$ErrorLogPath, [string]$PidPath) {
    $keyPath = Join-Path $RootPath 'open-terminal.key'
    $apiKey = ''
    if (Test-Path -LiteralPath $keyPath) {
        $apiKey = ("$(Get-Content -LiteralPath $keyPath -TotalCount 1)").Trim()
    }
    if ($apiKey.Length -lt 8) {
        throw "Open Terminal API key missing or invalid at $keyPath. Re-run scripts\install\install.ps1."
    }
    $openTerminalExe = Find-OpenTerminalExecutable $RootPath
    if (-not $openTerminalExe) {
        throw 'open-terminal.exe was not found. Re-run scripts\install\install.ps1.'
    }

    # The key goes to the child process through its environment, which Open
    # Terminal reads itself (OPEN_TERMINAL_API_KEY) - never on the command
    # line, where any local process could read it from the process list.
    $env:OPEN_TERMINAL_API_KEY = $apiKey
    # D-11: restrict Open Terminal's CORS to the hub origin the installer
    # recorded next to the API key (Open Terminal's own default allows any
    # origin). A missing file means an install from before the restriction
    # existed; leave Open Terminal's default alone there.
    $corsPath = Join-Path $RootPath 'open-terminal.cors-origins'
    if (Test-Path -LiteralPath $corsPath) {
        $corsOrigins = ("$(Get-Content -LiteralPath $corsPath -TotalCount 1)").Trim()
        if ($corsOrigins.Length -gt 0) {
            $env:OPEN_TERMINAL_CORS_ALLOWED_ORIGINS = $corsOrigins
        }
    }
    # The installer records the OpenCode it checked, so an older copy elsewhere on
    # PATH is not picked up instead.
    $openCodePointer = Join-Path $RootPath 'opencode-path.txt'
    if (Test-Path -LiteralPath $openCodePointer) {
        $openCodeExe = ("$(Get-Content -LiteralPath $openCodePointer -TotalCount 1 -Encoding UTF8)").Trim()
        if ($openCodeExe -and (Test-Path -LiteralPath $openCodeExe -PathType Leaf)) {
            $env:OPEN_TERMINAL_OPENCODE_COMMAND = $openCodeExe
        }
    }
    # Claude, Codex, and Gemini, when the installer set them up (agents.ps1).
    $agentsPath = Join-Path $RootPath 'acp-agents.json'
    if (Test-Path -LiteralPath $agentsPath) {
        $env:OPEN_TERMINAL_ACP_AGENTS = ("$(Get-Content -LiteralPath $agentsPath -Raw -Encoding UTF8)").Trim()
    }
    $claudePointer = Join-Path $RootPath 'claude-path.txt'
    if (Test-Path -LiteralPath $claudePointer) {
        $claudeRaw = ("$(Get-Content -LiteralPath $claudePointer -TotalCount 1 -Encoding UTF8)").Trim()
        $claudeExe = Resolve-ClaudeExecutable $claudeRaw
        if ($claudeExe) {
            $env:CLAUDE_CODE_EXECUTABLE = $claudeExe
        }
    }
    # Refresh Machine + User PATH and ensure common user-level CLI locations
    # (including OpenCode's default ~/.opencode/bin, private Node.js, and npm
    # globals) are on PATH so Open Terminal and ACP adapters discover CLIs.
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $pathParts = @()
    $nodeExe = Find-NodeExecutable $RootPath
    if ($nodeExe) {
        $nodeDirectory = Split-Path -Parent $nodeExe
        if ($nodeDirectory) { $pathParts += $nodeDirectory }
    }
    if ($env:USERPROFILE) {
        $pathParts += (Join-Path $env:USERPROFILE '.opencode\bin')
        $pathParts += (Join-Path $env:USERPROFILE '.local\bin')
    }
    if ($env:APPDATA) { $pathParts += (Join-Path $env:APPDATA 'npm') }
    $openTerminalDir = Split-Path -Parent $openTerminalExe
    if ($openTerminalDir) { $pathParts += $openTerminalDir }
    if ($userPath) { $pathParts += ($userPath -split ';') }
    if ($machinePath) { $pathParts += ($machinePath -split ';') }
    if ($env:Path) { $pathParts += ($env:Path -split ';') }
    $dedupedPath = New-Object System.Collections.Generic.List[string]
    $seenPath = @{}
    foreach ($entry in $pathParts) {
        $trimmed = "$entry".Trim()
        if (-not $trimmed) { continue }
        $key = $trimmed.ToLowerInvariant()
        if ($seenPath.ContainsKey($key)) { continue }
        $seenPath[$key] = $true
        $dedupedPath.Add($trimmed)
    }
    if ($dedupedPath.Count -gt 0) {
        $env:Path = ($dedupedPath -join ';')
    }
    if ([string]::IsNullOrWhiteSpace($env:CLAUDE_CODE_GIT_BASH_PATH)) {
        $gitBash = Find-GitBashExecutable
        if ($gitBash) {
            $env:CLAUDE_CODE_GIT_BASH_PATH = $gitBash
        }
    }

    $argumentLine = 'run --host {0} --port {1}' -f $BindHost, $Port
    $workingDirectory = $env:USERPROFILE
    if (-not $workingDirectory) { $workingDirectory = $RootPath }

    $sessionCtx = Get-DesktopSessionContext
    if ($sessionCtx.InteractiveDesktop) {
        Write-TaskLog ("desktop session: {0} (live desktop capture supported)" -f $sessionCtx.Summary)
    } else {
        Write-TaskLog ("WARNING: {0}" -f $sessionCtx.Warning)
    }
    try {
        $taskObj = Get-ScheduledTask -TaskName 'MoreHelm Open Terminal' -ErrorAction SilentlyContinue
        if ($taskObj -and $taskObj.Principal) {
            $principalCheck = Test-InteractiveTaskPrincipal -LogonType "$($taskObj.Principal.LogonType)" -UserId "$($taskObj.Principal.UserId)"
            if (-not $principalCheck.Interactive -and $principalCheck.Warning) {
                Write-TaskLog ("WARNING: {0}" -f $principalCheck.Warning)
            }
        }
    } catch {
        # Ignore when ScheduledTasks module is unavailable or restricted.
    }

    $runDir = Split-Path -Parent $PidPath
    $stopSignalPath = Join-Path $runDir 'terminal.stop'
    $userStoppedPath = Join-Path $runDir 'terminal.user-stopped'
    $supervisorPidPath = Join-Path $runDir 'terminal.supervisor.pid'
    if (Test-Path -LiteralPath $userStoppedPath) {
        Write-TaskLog 'Open Terminal is paused by user stop marker (exiting 0 until explicitly started)'
        return 0
    }
    Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
    try { Set-Content -LiteralPath $supervisorPidPath -Value "$PID" -Encoding ASCII } catch { }

    $trayStatus = ("MoreHelm Open Terminal - Running ({0}:{1})" -f $BindHost, $Port)
    $attempt = 0
    $consecutiveFailures = 0
    try {
        while ($true) {
            $attempt++
            $ready = Wait-ForBindAddress -BindHost $BindHost -StopSignalPath $stopSignalPath -UserStoppedPath $userStoppedPath
            if (-not $ready) {
                Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
                Write-TaskLog 'Open Terminal stop requested while waiting for bind address (exiting 0)'
                return 0
            }
            if ($attempt -gt 1) {
                Move-PreviousLog $LogPath
                Move-PreviousLog $ErrorLogPath
            }
            Write-TaskLog ("starting Open Terminal on http://{0}:{1} (attempt {2})" -f $BindHost, $Port, $attempt)
            $startedAt = Get-Date
            $exitCode = Start-LoggedProcess `
                -Executable $openTerminalExe `
                -ArgumentLine $argumentLine `
                -OutLog $LogPath `
                -ErrLog $ErrorLogPath `
                -PidPath $PidPath `
                -WorkingDirectory $workingDirectory `
                -EnableTray `
                -TrayStatus $trayStatus `
                -TunnelRootPath $RootPath `
                -TunnelPort $Port
            if ($script:LastLoggedProcessStoppedByUser -or (Test-TerminalStopRequested -StopSignalPath $stopSignalPath -UserStoppedPath $userStoppedPath)) {
                Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
                return 0
            }
            $uptimeSeconds = ((Get-Date) - $startedAt).TotalSeconds
            if ($uptimeSeconds -ge 60) {
                $consecutiveFailures = 1
            } else {
                $consecutiveFailures++
            }
            $delaySeconds = Get-TerminalRestartDelaySeconds -ConsecutiveFailures $consecutiveFailures
            Write-TaskLog ("Open Terminal exited unexpectedly (code {0}, uptime {1}s); restarting in {2}s (consecutive failures: {3})" -f $exitCode, [int]$uptimeSeconds, $delaySeconds, $consecutiveFailures)
            $backoffDeadline = (Get-Date).AddSeconds($delaySeconds)
            while ((Get-Date) -lt $backoffDeadline) {
                if (Test-TerminalStopRequested -StopSignalPath $stopSignalPath -UserStoppedPath $userStoppedPath) {
                    Remove-Item -LiteralPath $stopSignalPath -Force -ErrorAction SilentlyContinue
                    Write-TaskLog 'Open Terminal stop requested during restart backoff (exiting 0)'
                    return 0
                }
                Start-Sleep -Milliseconds 500
            }
        }
    } finally {
        Remove-Item -LiteralPath $supervisorPidPath -Force -ErrorAction SilentlyContinue
    }
}

try {
    if ([string]::IsNullOrWhiteSpace($Root)) {
        $Root = Join-Path $env:USERPROFILE '.morehelm'
    }
    $Root = [Environment]::ExpandEnvironmentVariables($Root)
    $Root = [IO.Path]::GetFullPath($Root)

    $logDirectory = Join-Path $Root 'logs'
    $runDirectory = Join-Path $Root 'run'
    New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
    New-Item -ItemType Directory -Force -Path $runDirectory | Out-Null

    $logPath = Join-Path $logDirectory ("{0}.log" -f $Role)
    $errorLogPath = Join-Path $logDirectory ("{0}.error.log" -f $Role)
    $pidPath = Join-Path $runDirectory ("{0}.pid" -f $Role)
    $script:launcherLogPath = Join-Path $logDirectory ("{0}.launcher.log" -f $Role)
    [void](Invoke-BoundedLogRotation -Path $script:launcherLogPath)
    Move-PreviousLog $logPath
    Move-PreviousLog $errorLogPath

    Write-TaskLog ("MoreHelm task launcher: role '{0}', root {1}" -f $Role, $Root)

    $exitCode = 0
    if ($Role -eq 'server') {
        $exitCode = Invoke-ServerRole -RootPath $Root -Port $ServerPort -LogPath $logPath -ErrorLogPath $errorLogPath -PidPath $pidPath
    } else {
        $exitCode = Invoke-TerminalRole -RootPath $Root -Port $TerminalPort -BindHost $TerminalBind -LogPath $logPath -ErrorLogPath $errorLogPath -PidPath $pidPath
    }
    exit $exitCode
} catch {
    Write-TaskLog ("ERROR: {0}" -f $_.Exception.Message)
    exit 1
}
