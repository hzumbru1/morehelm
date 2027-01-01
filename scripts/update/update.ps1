#Requires -Version 5.1
<#
.SYNOPSIS
    Safely update one per-user MoreHelm hub on Windows.

.DESCRIPTION
    Backs up the environment (when present) and the selected PostgreSQL/PGlite
    database, fast-forwards a clean checkout, runs npm ci/typecheck/web build,
    restarts only the "MoreHelm Server" Scheduled Task, and checks health.
    Any update failure triggers source/config/database rollback and a second
    health check. Failed new data is moved or dumped separately, never deleted.

    The default installation is %USERPROFILE%\.morehelm and the checkout is
    <prefix>\src (legacy <source>\morehelm layouts remain supported). With no
    etc\hub.env, the Windows launcher defaults are used: port 8787 and
    <prefix>\data for PGlite.

.PARAMETER Prefix
    Existing per-user installation directory. Default: %USERPROFILE%\.morehelm.

.PARAMETER Source
    Existing git checkout root. Default: <prefix>\src.

.PARAMETER DryRun
    Print every action without changing files, the checkout, or the task.

.PARAMETER NoPull
    Build the current commit without contacting the git remote.

.PARAMETER HealthTimeout
    Health check timeout in seconds (1-600). Default: 60.

.NOTES
    ASCII-only and compatible with Windows PowerShell 5.1 and PowerShell 7.
#>
[CmdletBinding()]
param(
    [string]$Prefix = '',
    [string]$Source = '',
    [switch]$DryRun,
    [switch]$NoPull,
    [ValidateRange(1, 600)]
    [int]$HealthTimeout = 60
)

$ErrorActionPreference = 'Stop'
$ServerTaskName = 'MoreHelm Server'
$TerminalTaskName = 'MoreHelm Open Terminal'
$script:BackupDir = ''
$script:LockDir = ''
$script:LockHeld = $false
$script:ServerStopped = $false
$script:RollbackNeeded = $false
$script:RollbackSucceeded = $false
$script:DecodedEnv = ''
$script:EnvPort = '8787'
$script:EnvDatabaseUrl = ''

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}
function Write-Detail([string]$Message) { Write-Host "    $Message" }
function Write-Plan([string]$Message) { Write-Host "    [dry-run] $Message" -ForegroundColor Yellow }
function Write-Warn([string]$Message) { Write-Host "    WARNING: $Message" -ForegroundColor Yellow }

function Get-FullPath([string]$Path) {
    $expanded = [Environment]::ExpandEnvironmentVariables($Path)
    if (-not [IO.Path]::IsPathRooted($expanded)) {
        $expanded = Join-Path (Get-Location).Path $expanded
    }
    return [IO.Path]::GetFullPath($expanded)
}

function Get-ExistingDirectory([string]$Path, [string]$Label) {
    $full = Get-FullPath $Path
    if (-not (Test-Path -LiteralPath $full -PathType Container)) {
        throw "$Label does not exist: $full"
    }
    return (Resolve-Path -LiteralPath $full).ProviderPath
}

function Assert-DedicatedPath([string]$Path, [string]$Label) {
    $trimChars = [char[]]"\/"
    $root = [IO.Path]::GetPathRoot($Path)
    if ($root -and ($Path.TrimEnd($trimChars) -ieq $root.TrimEnd($trimChars))) {
        throw "$Label must be a dedicated directory, not a filesystem root."
    }
    if ($env:USERPROFILE) {
        $profile = [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd($trimChars)
        if ($Path.TrimEnd($trimChars) -ieq $profile) {
            throw "$Label must be a dedicated directory, not the user profile."
        }
    }
}

function Get-ToolPath([string]$Name) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if ($command -and $command.Source) { return $command.Source }
    return $null
}

function ConvertTo-DisplayCommand([string]$File, [string[]]$Arguments) {
    $parts = @($File)
    foreach ($argument in $Arguments) {
        if ($argument -match '[\s"]') {
            $parts += ('"{0}"' -f ($argument -replace '"', '\"'))
        } else {
            $parts += $argument
        }
    }
    return $parts -join ' '
}

function Invoke-NativeInDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Directory,
        [Parameter(Mandatory = $true)][string]$File,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$Description
    )
    if ($DryRun) {
        Write-Plan ("(cd `"{0}`" && {1})" -f $Directory, (ConvertTo-DisplayCommand $File $Arguments))
        return
    }
    Push-Location $Directory
    try {
        & $File @Arguments
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) { throw "$Description failed (exit code $code)." }
}

# Decode installer-style KEY=VALUE assignments without Invoke-Expression,
# dot-sourcing, variable expansion, or command execution. Shell syntax in values
# remains literal. Only PORT and DATABASE_URL are retained.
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
    $script:DecodedEnv = $decoded
}

function Read-HubEnvironment([string]$Path, [string]$DefaultDataDir) {
    $script:EnvPort = '8787'
    $script:EnvDatabaseUrl = 'pglite:///' + ($DefaultDataDir -replace '\\', '/')
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }

    foreach ($line in [IO.File]::ReadLines($Path)) {
        $match = [regex]::Match($line, '^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
        if (-not $match.Success) { continue }
        $key = $match.Groups[2].Value
        if ($key -ne 'PORT' -and $key -ne 'DATABASE_URL') { continue }
        try {
            ConvertFrom-EnvValue $match.Groups[3].Value
        } catch {
            throw "Invalid quoting for $key in hub.env."
        }
        if ($key -eq 'PORT') { $script:EnvPort = $script:DecodedEnv }
        if ($key -eq 'DATABASE_URL') { $script:EnvDatabaseUrl = $script:DecodedEnv }
    }
}

function Find-NodeAndNpm([string]$RootPath) {
    $candidates = @()
    $pointer = Join-Path $RootPath 'node-path.txt'
    if (Test-Path -LiteralPath $pointer -PathType Leaf) {
        $candidates += ("$(Get-Content -LiteralPath $pointer -TotalCount 1)").Trim()
    }
    $candidates += Join-Path $RootPath 'node\node.exe'
    $fromPath = Get-ToolPath 'node.exe'
    if (-not $fromPath) { $fromPath = Get-ToolPath 'node' }
    if ($fromPath) { $candidates += $fromPath }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            $script:NodeExe = (Resolve-Path -LiteralPath $candidate).ProviderPath
            break
        }
    }
    if (-not $script:NodeExe) { throw 'Node.js was not found; run the MoreHelm installer first.' }

    $nodeDir = Split-Path -Parent $script:NodeExe
    $script:NpmExe = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path -LiteralPath $script:NpmExe -PathType Leaf)) {
        $script:NpmExe = Get-ToolPath 'npm.cmd'
    }
    if (-not $script:NpmExe) { throw 'npm.cmd was not found next to Node.js or on PATH.' }
    $env:Path = "$nodeDir;$env:Path"
}

function Set-DatabaseConfiguration {
    $url = $script:EnvDatabaseUrl
    if ([string]::IsNullOrWhiteSpace($url)) {
        throw 'DATABASE_URL is empty; an in-memory database cannot be backed up.'
    }
    $script:DatabaseUrl = $url.Trim()
    if ($script:DatabaseUrl -match '^(?i)postgres(ql)?://') {
        $script:DatabaseKind = 'postgres'
        if (-not $DryRun) {
            $script:PgDumpExe = Get-ToolPath 'pg_dump.exe'
            if (-not $script:PgDumpExe) { $script:PgDumpExe = Get-ToolPath 'pg_dump' }
            $script:PgRestoreExe = Get-ToolPath 'pg_restore.exe'
            if (-not $script:PgRestoreExe) { $script:PgRestoreExe = Get-ToolPath 'pg_restore' }
            if (-not $script:PgDumpExe -or -not $script:PgRestoreExe) {
                throw 'PostgreSQL updates require pg_dump and pg_restore on PATH.'
            }
        }
        return
    }
    if ($script:DatabaseUrl -notmatch '^(?i)pglite:') {
        throw 'DATABASE_URL must select PostgreSQL or persistent PGlite; in-memory/unknown databases are not supported.'
    }
    $script:DatabaseKind = 'pglite'

    # Match the server's pglite URL parser without printing the configured URL.
    $program = @'
const path = require("node:path");
const input = process.argv[1].trim();
let rest = input.slice(input.indexOf(":") + 1);
if (rest.startsWith("//")) rest = rest.slice(2);
let decoded;
try { decoded = decodeURIComponent(rest); } catch { decoded = rest; }
if (process.platform === "win32" && /^\/[A-Za-z]:([\\/]|$)/.test(decoded)) decoded = decoded.slice(1);
if (!decoded || decoded === "/" || /[\0\r\n]/.test(decoded)) process.exit(2);
process.stdout.write(path.resolve(process.argv[2], decoded));
'@
    $pgliteRaw = & $script:NodeExe -e $program $script:DatabaseUrl $script:AppDir 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $pgliteRaw) { throw 'PGlite DATABASE_URL has no safe data directory.' }
    $pglitePath = Get-ExistingDirectory "$pgliteRaw" 'PGlite data directory'
    Assert-DedicatedPath $pglitePath 'PGlite data directory'
    $forbidden = @($script:PrefixPath, $script:SourcePath, $script:AppDir, $script:BackupRoot)
    foreach ($path in $forbidden) {
        if ($pglitePath -ieq $path) { throw 'PGlite data directory overlaps an installation or source path.' }
    }
    $separator = [IO.Path]::DirectorySeparatorChar
    $dataWithSeparator = $pglitePath.TrimEnd([char[]]"\/") + $separator
    foreach ($childParent in @($script:SourcePath, $script:BackupRoot)) {
        $childParentWithSeparator = $childParent.TrimEnd([char[]]"\/") + $separator
        if ($dataWithSeparator.StartsWith($childParentWithSeparator, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'PGlite data must be outside the source checkout and backup directory.'
        }
    }
    foreach ($parent in @($script:PrefixPath, $script:SourcePath)) {
        $parentWithSeparator = $parent.TrimEnd([char[]]"\/") + $separator
        if ($parentWithSeparator.StartsWith($dataWithSeparator, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'PGlite data directory must not contain the installation or source checkout.'
        }
    }
    $script:PgliteDir = $pglitePath
}

function Protect-BackupItem([string]$Path) {
    try {
        $item = Get-Item -LiteralPath $Path -Force
        $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $aclExt = 'System.IO.FileSystemAclExtensions' -as [type]
        if ($item.PSIsContainer) {
            $acl = New-Object -TypeName System.Security.AccessControl.DirectorySecurity
            $acl.SetAccessRuleProtection($true, $false)
            $rule = New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
                $userSid,
                [Security.AccessControl.FileSystemRights]::FullControl,
                [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
                [Security.AccessControl.PropagationFlags]::None,
                [Security.AccessControl.AccessControlType]::Allow
            )
            $acl.SetAccessRule($rule)
        } else {
            $acl = New-Object -TypeName System.Security.AccessControl.FileSecurity
            $acl.SetAccessRuleProtection($true, $false)
            $rule = New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
                $userSid,
                [Security.AccessControl.FileSystemRights]::FullControl,
                [Security.AccessControl.AccessControlType]::Allow
            )
            $acl.SetAccessRule($rule)
        }
        if ($null -ne $aclExt) {
            $aclExt::SetAccessControl($item, $acl)
        } else {
            $item.SetAccessControl($acl)
        }
    } catch {
        Write-Warn "could not restrict ACL on $Path; protect the backup directory manually."
    }
}

function Stop-MoreHelmServer {
    if ($DryRun) {
        Write-Plan "stop only Scheduled Task '$ServerTaskName' and its recorded MoreHelm node child"
        return
    }
    $task = Get-ScheduledTask -TaskName $ServerTaskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "Scheduled Task '$ServerTaskName' is not registered." }
    if ($task.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $ServerTaskName -ErrorAction Stop
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            Start-Sleep -Milliseconds 500
            $task = Get-ScheduledTask -TaskName $ServerTaskName -ErrorAction Stop
            if ($task.State -ne 'Running') { break }
        }
        if ($task.State -eq 'Running') { throw "Scheduled Task '$ServerTaskName' did not stop." }
    }

    # Task Scheduler can stop the PowerShell wrapper without stopping Node.
    # Use only the installation's pid file, and verify the command line names
    # this app before killing anything. Never kill a process based on port alone.
    $pidPath = Join-Path $script:PrefixPath 'run\server.pid'
    if (Test-Path -LiteralPath $pidPath -PathType Leaf) {
        $rawPid = ("$(Get-Content -LiteralPath $pidPath -TotalCount 1)").Trim()
        $childPid = 0
        if ([int]::TryParse($rawPid, [ref]$childPid) -and $childPid -gt 0) {
            $process = Get-Process -Id $childPid -ErrorAction SilentlyContinue
            if ($process -and $process.ProcessName -eq 'node') {
                $commandLine = ''
                try {
                    $nativeProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $childPid" -ErrorAction Stop
                    $commandLine = "$($nativeProcess.CommandLine)"
                } catch {
                    Write-Warn 'could not verify the recorded node command line; leaving the process alone.'
                }
                if ($commandLine.IndexOf($script:AppDir, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
                    throw "Recorded node pid $childPid could not be verified as this MoreHelm app; stop it manually before updating."
                }
                Stop-Process -Id $childPid -Force -ErrorAction Stop
                try { Wait-Process -Id $childPid -Timeout 10 -ErrorAction Stop } catch { }
                $remaining = Get-Process -Id $childPid -ErrorAction SilentlyContinue
                if ($remaining) { throw "Recorded MoreHelm node pid $childPid did not stop." }
                Write-Detail "stopped the recorded MoreHelm node child (pid $childPid)"
            }
        }
    }
    $script:ServerStopped = $true
    Write-Detail 'stopped only the MoreHelm server task'
}

function Start-MoreHelmServer {
    if ($DryRun) {
        Write-Plan "start only Scheduled Task '$ServerTaskName'"
        return
    }
    Start-ScheduledTask -TaskName $ServerTaskName -ErrorAction Stop
    $script:ServerStopped = $false
    Write-Detail 'started only the MoreHelm server task'
}

function Restart-MoreHelmServer {
    if ($DryRun) {
        Write-Plan "restart only Scheduled Task '$ServerTaskName'"
        return
    }
    $task = Get-ScheduledTask -TaskName $ServerTaskName -ErrorAction SilentlyContinue
    if (-not $task) { throw "Scheduled Task '$ServerTaskName' is not registered." }
    if ($task.State -eq 'Running') { Stop-MoreHelmServer }
    Start-MoreHelmServer
    Write-Detail 'restarted the MoreHelm server task'
}

function Wait-ForHealth([string]$Url) {
    if ($DryRun) {
        Write-Plan "poll $Url for up to $HealthTimeout seconds"
        return $true
    }
    $deadline = (Get-Date).AddSeconds($HealthTimeout)
    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
                Write-Detail "health check passed: $Url"
                return $true
            }
        } catch {
            # The service may still be starting.
        }
        Start-Sleep -Seconds 1
    }
    return $false
}

function Acquire-UpdateLock {
    if ($DryRun) { return }
    try {
        New-Item -ItemType Directory -Path $script:LockDir -ErrorAction Stop | Out-Null
        $script:LockHeld = $true
    } catch {
        throw "Another update may be running ($($script:LockDir) exists). Inspect it before removing a stale empty lock."
    }
}

function Release-UpdateLock {
    if (-not $script:LockHeld) { return }
    $expected = Join-Path $script:PrefixPath '.update-lock'
    if ($script:LockDir -eq $expected -and (Test-Path -LiteralPath $script:LockDir -PathType Container)) {
        # Non-recursive removal of the exact empty directory created above.
        Remove-Item -LiteralPath $script:LockDir -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $script:LockDir) { Write-Warn "could not remove update lock $($script:LockDir); inspect it manually." }
    }
    $script:LockHeld = $false
}

function Protect-BackupTree([string]$Path) {
    Protect-BackupItem $Path
}

function New-UpdateBackup {
    $timestamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    if ($DryRun) {
        $script:BackupDir = Join-Path $script:BackupRoot "$timestamp-dry-run"
        Write-Plan "create private backup directory under $($script:BackupRoot)\$timestamp-<unique>"
        Write-Plan "record old commit $script:OldCommit without recording environment values"
        return
    }
    New-Item -ItemType Directory -Force -Path $script:BackupRoot | Out-Null
    $script:BackupRoot = (Resolve-Path -LiteralPath $script:BackupRoot).ProviderPath
    $backupParent = Split-Path -Parent $script:BackupRoot
    if ($backupParent -ine $script:PrefixPath) { throw 'Backup directory must be a direct child of the verified prefix.' }
    Protect-BackupTree $script:BackupRoot
    $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $script:BackupDir = Join-Path $script:BackupRoot "$timestamp-$suffix"
    New-Item -ItemType Directory -Path $script:BackupDir -ErrorAction Stop | Out-Null
    Protect-BackupTree $script:BackupDir
    $metadata = @("old_commit=$script:OldCommit", "created_utc=$timestamp", "database=$script:DatabaseKind")
    Set-Content -LiteralPath (Join-Path $script:BackupDir 'update.meta') -Value $metadata -Encoding ASCII
    Write-Detail "backup directory: $($script:BackupDir)"
}

function Backup-HubEnvironment {
    if (-not (Test-Path -LiteralPath $script:HubEnv -PathType Leaf)) {
        Write-Detail 'no hub.env is present; using the standard Windows launcher database and port defaults'
        return
    }
    if ($DryRun) {
        Write-Plan 'copy hub.env into the private backup (contents are never printed)'
        return
    }
    $destination = Join-Path $script:BackupDir 'hub.env'
    Copy-Item -LiteralPath $script:HubEnv -Destination $destination -Force
    Protect-BackupItem $destination
}

function Invoke-PgDump([string]$Destination, [string]$Label) {
    if ($DryRun) {
        Write-Plan "pg_dump $Label to $Destination (connection string redacted)"
        return
    }
    $logPath = Join-Path $script:BackupDir 'postgres.log'
    & $script:PgDumpExe --dbname="$script:DatabaseUrl" --format=custom --file="$Destination" >> $logPath 2>&1
    $code = $LASTEXITCODE
    Protect-BackupItem $logPath
    if ($code -ne 0) { throw "pg_dump failed for $Label; see the private postgres.log in the backup." }
    if (-not (Test-Path -LiteralPath $Destination -PathType Leaf)) { throw 'pg_dump did not create a backup file.' }
    if ((Get-Item -LiteralPath $Destination).Length -eq 0) { throw 'pg_dump created an empty backup file.' }
    Protect-BackupItem $Destination
}

function Backup-Database {
    Write-Step 'Backing up the database'
    if ($script:DatabaseKind -eq 'postgres') {
        Invoke-PgDump (Join-Path $script:BackupDir 'postgres.dump') 'the current database'
        Write-Detail 'PostgreSQL backup complete (connection details redacted)'
        return
    }
    Stop-MoreHelmServer
    if ($DryRun) {
        Write-Plan "Copy-Item -Recurse <verified PGlite data directory> $($script:BackupDir)\pglite"
    } else {
        Copy-Item -LiteralPath $script:PgliteDir -Destination (Join-Path $script:BackupDir 'pglite') -Recurse -Force -ErrorAction Stop
        Protect-BackupTree (Join-Path $script:BackupDir 'pglite')
    }
    Write-Detail 'PGlite backup complete; the server remains stopped for the Windows build'
}

function Build-MoreHelmApp {
    Write-Step 'Installing dependencies, typechecking, and building the web UI'
    Invoke-NativeInDirectory -Directory $script:AppDir -File $script:NpmExe -Arguments @('ci', '--include=dev') -Description 'npm ci'
    Invoke-NativeInDirectory -Directory $script:AppDir -File $script:NpmExe -Arguments @('run', 'typecheck') -Description 'npm run typecheck'
    Invoke-NativeInDirectory -Directory $script:AppDir -File $script:NpmExe -Arguments @('run', 'build', '-w', 'apps/web') -Description 'web build'
    if (-not $DryRun -and -not (Test-Path -LiteralPath (Join-Path $script:AppDir 'apps\web\dist\index.html') -PathType Leaf)) {
        throw 'The web build did not produce apps\web\dist\index.html.'
    }
}

function Restore-OldCommit {
    if ($script:OldBranch) {
        Invoke-NativeInDirectory -Directory $script:SourcePath -File $script:GitExe -Arguments @('-C', $script:SourcePath, 'checkout', '--force', '-B', $script:OldBranch, $script:OldCommit) -Description 'git rollback checkout'
    } else {
        Invoke-NativeInDirectory -Directory $script:SourcePath -File $script:GitExe -Arguments @('-C', $script:SourcePath, 'checkout', '--force', $script:OldCommit) -Description 'git rollback checkout'
    }
}

function Restore-HubEnvironment {
    if (-not (Test-Path -LiteralPath (Join-Path $script:BackupDir 'hub.env') -PathType Leaf)) { return }
    if (Test-Path -LiteralPath $script:HubEnv -PathType Leaf) {
        Copy-Item -LiteralPath $script:HubEnv -Destination (Join-Path $script:BackupDir 'failed-hub.env') -Force
    }
    Copy-Item -LiteralPath (Join-Path $script:BackupDir 'hub.env') -Destination $script:HubEnv -Force
}

function Restore-Pglite {
    $expectedParent = (Resolve-Path -LiteralPath $script:BackupRoot).ProviderPath
    $actualParent = (Resolve-Path -LiteralPath $script:BackupDir).ProviderPath | Split-Path -Parent
    if ($actualParent -ine $expectedParent) { throw 'Backup path validation failed; refusing to move PGlite data.' }
    $failedDir = Join-Path $script:BackupDir 'failed-pglite'
    if (Test-Path -LiteralPath $script:PgliteDir -PathType Container) {
        if (Test-Path -LiteralPath $failedDir) { throw 'failed-pglite already exists in the backup.' }
        Move-Item -LiteralPath $script:PgliteDir -Destination $failedDir -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $script:PgliteDir) { throw 'The failed PGlite directory still exists after the move.' }
    Copy-Item -LiteralPath (Join-Path $script:BackupDir 'pglite') -Destination $script:PgliteDir -Recurse -Force -ErrorAction Stop
    Write-Detail 'old PGlite data restored; failed new data is preserved separately'
}

function Restore-Postgres {
    # Refuse to overwrite the failed state unless its separate dump succeeded.
    Invoke-PgDump (Join-Path $script:BackupDir 'failed-postgres.dump') 'the failed new database'
    $logPath = Join-Path $script:BackupDir 'postgres.log'
    & $script:PgRestoreExe --clean --if-exists --exit-on-error --dbname="$script:DatabaseUrl" (Join-Path $script:BackupDir 'postgres.dump') >> $logPath 2>&1
    $code = $LASTEXITCODE
    Protect-BackupItem $logPath
    if ($code -ne 0) { throw 'pg_restore failed; see the private postgres.log in the backup.' }
    Write-Detail 'old PostgreSQL data restored; failed new data was dumped separately'
}

function Find-UvExecutable {
    $candidates = @()
    $fromPath = Get-ToolPath 'uv.exe'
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

function Stop-MoreHelmOpenTerminal {
    if ($DryRun) {
        Write-Plan "stop Scheduled Task '$TerminalTaskName' and wait for its child process to exit"
        return $false
    }
    $task = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
    $wasRunning = [bool]($task -and $task.State -eq 'Running')
    $runDir = Join-Path $script:PrefixPath 'run'
    $stopSignalPath = Join-Path $runDir 'terminal.stop'
    $pidPath = Join-Path $runDir 'terminal.pid'

    if ($wasRunning -and (Test-Path -LiteralPath $runDir -PathType Container)) {
        try { Set-Content -LiteralPath $stopSignalPath -Value 'stop' -Encoding ASCII -ErrorAction SilentlyContinue } catch { }
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
            Start-Sleep -Milliseconds 500
            $task = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
            if (-not $task -or $task.State -ne 'Running') { break }
        }
    }

    if ($task -and $task.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            Start-Sleep -Milliseconds 500
            $task = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
            if (-not $task -or $task.State -ne 'Running') { break }
        }
    }

    # Verify and terminate any orphaned open-terminal/python child process recorded in run\terminal.pid
    # so Windows releases file locks on open-terminal.exe before uv upgrades or restarts it.
    if (Test-Path -LiteralPath $pidPath -PathType Leaf) {
        $rawPid = ("$(Get-Content -LiteralPath $pidPath -TotalCount 1 -ErrorAction SilentlyContinue)").Trim()
        $childPid = 0
        if ([int]::TryParse($rawPid, [ref]$childPid) -and $childPid -gt 0) {
            $proc = Get-Process -Id $childPid -ErrorAction SilentlyContinue
            if ($proc) {
                $isOpenTerminal = ($proc.ProcessName -ieq 'open-terminal')
                if (-not $isOpenTerminal -and $proc.ProcessName -match '^python') {
                    try {
                        $native = Get-CimInstance Win32_Process -Filter "ProcessId = $childPid" -ErrorAction SilentlyContinue
                        if ($native -and "$($native.CommandLine)" -match 'open-terminal') { $isOpenTerminal = $true }
                    } catch { }
                }
                if ($isOpenTerminal) {
                    $wasRunning = $true
                    $taskkill = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\taskkill.exe' } else { 'taskkill.exe' }
                    try { & $taskkill /PID $childPid /T /F 2>$null | Out-Null } catch { }
                    Stop-Process -Id $childPid -Force -ErrorAction SilentlyContinue
                    try { Wait-Process -Id $childPid -Timeout 5 -ErrorAction SilentlyContinue } catch { }
                }
            }
        }
    }

    if ($wasRunning) { Start-Sleep -Milliseconds 500 }
    return $wasRunning
}

# Deliberate, pinned Open Terminal update - never a silent floating
# upgrade. The target is the pin in the UPDATED checkout's installer
# ($OpenTerminalVersion in scripts\install\install.ps1, the source of
# truth). Reports current vs target and skips cleanly when they match.
# Runs after the hub is healthy and never rolls the hub back: a failure
# is warned about loudly, with the manual remedy named.
function Update-OpenTerminal {
    Write-Step 'Updating Open Terminal to the pinned version'
    $installerPath = Join-Path $script:AppDir 'scripts\install\install.ps1'
    $pin = $null
    if (Test-Path -LiteralPath $installerPath) {
        $match = Select-String -LiteralPath $installerPath -Pattern '^\$OpenTerminalVersion = ''([0-9.]+)''' | Select-Object -First 1
        if ($match) { $pin = $match.Matches[0].Groups[1].Value }
    }
    if (-not $pin) {
        Write-Warn "could not read the Open Terminal pin from $installerPath; skipping the Open Terminal update"
        return
    }
    $uv = Find-UvExecutable
    if (-not $uv) {
        Write-Detail 'uv was not found; skipping the Open Terminal update'
        return
    }
    $toolList = ((& $uv tool list 2>$null) | Out-String)
    $current = $null
    foreach ($line in ($toolList -split "`n")) {
        if ($line -match '^open-terminal\s+v?([0-9.]+)') { $current = $Matches[1]; break }
    }
    if (-not $current) {
        Write-Detail 'Open Terminal is not installed as a uv tool; skipping'
        return
    }
    Write-Detail "Open Terminal: current v$current, pinned v$pin"
    if ($current -eq $pin) {
        Write-Detail 'already at the pinned version; nothing to do'
        return
    }
    if ($DryRun) {
        [void](Stop-MoreHelmOpenTerminal)
        Write-Plan "uv tool install --force open-terminal==$pin"
        Write-Plan "start Scheduled Task '$TerminalTaskName' so v$pin takes effect"
        return
    }
    $task = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
    $wasRunning = Stop-MoreHelmOpenTerminal
    $installCode = 1
    try {
        & $uv tool install --force "open-terminal==$pin"
        $installCode = $LASTEXITCODE
    } finally {
        if ($task -and ($wasRunning -or $installCode -eq 0)) {
            Start-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
            Write-Detail "started Scheduled Task '$TerminalTaskName'"
        }
    }
    if ($installCode -ne 0) {
        Write-Warn "Open Terminal update to v$pin FAILED - the hub update itself succeeded. Re-run the installer, or update manually: uv tool install 'open-terminal==$pin'"
        return
    }
    Write-Detail "Open Terminal updated to v$pin"
}

# Claude, Codex, and Gemini adapters follow the pins of the updated checkout.
function Update-Agents {
    $agentsScript = Join-Path $script:AppDir 'scripts\install\agents.ps1'
    if ($DryRun -or -not (Test-Path -LiteralPath $agentsScript)) { return }
    . $agentsScript
    $listPath = Join-Path $script:PrefixPath 'acp-agents.json'
    $claudePath = Join-Path $script:PrefixPath 'claude-path.txt'
    $beforeAgents = if (Test-Path -LiteralPath $listPath) { Get-Content -LiteralPath $listPath -Raw } else { '' }
    $beforeClaude = if (Test-Path -LiteralPath $claudePath) { Get-Content -LiteralPath $claudePath -Raw } else { '' }
    Install-Agents -RootPath $script:PrefixPath -Node $script:NodeExe
    $afterAgents = if (Test-Path -LiteralPath $listPath) { Get-Content -LiteralPath $listPath -Raw } else { '' }
    $afterClaude = if (Test-Path -LiteralPath $claudePath) { Get-Content -LiteralPath $claudePath -Raw } else { '' }
    $task = Get-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
    if ($task -and ($afterAgents -ne $beforeAgents -or $afterClaude -ne $beforeClaude)) {
        [void](Stop-MoreHelmOpenTerminal)
        Start-ScheduledTask -TaskName $TerminalTaskName -ErrorAction SilentlyContinue
        Write-Detail "restarted Scheduled Task '$TerminalTaskName' after agent configuration update"
    }
}

function Invoke-UpdateRollback {
    $script:RollbackSucceeded = $false
    $errors = New-Object 'System.Collections.Generic.List[string]'
    $stopped = $false
    Write-Step "Update failed; rolling back to $script:OldCommit"
    Write-Warn "backup and failed-state artifacts will remain in $($script:BackupDir)"

    try { Stop-MoreHelmServer; $stopped = $true } catch { $errors.Add($_.Exception.Message) }
    try { Restore-OldCommit } catch { $errors.Add($_.Exception.Message) }
    try { Restore-HubEnvironment } catch { $errors.Add($_.Exception.Message) }
    if ($stopped) {
        try {
            if ($script:DatabaseKind -eq 'pglite') { Restore-Pglite } else { Restore-Postgres }
        } catch {
            $errors.Add($_.Exception.Message)
        }
    } else {
        $errors.Add('Database restore skipped because the server could not be stopped.')
    }
    try { Build-MoreHelmApp } catch { $errors.Add($_.Exception.Message) }
    try { Start-MoreHelmServer } catch { $errors.Add($_.Exception.Message) }
    try {
        if (-not (Wait-ForHealth $script:HealthUrl)) { $errors.Add("Rollback health check failed at $($script:HealthUrl).") }
    } catch {
        $errors.Add($_.Exception.Message)
    }

    if ($errors.Count -eq 0) {
        if (-not $DryRun) { Add-Content -LiteralPath (Join-Path $script:BackupDir 'update.meta') -Value 'rollback_complete=1' -Encoding ASCII }
        $script:RollbackSucceeded = $true
        Write-Detail 'rollback completed and the old version is healthy'
        return
    }
    foreach ($message in $errors) { Write-Warn "rollback: $message" }
}

try {
    if ([Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
        throw 'This updater targets Windows. Use update.sh on macOS or Linux.'
    }
    Write-Step 'Validating the existing MoreHelm installation'
    if ([string]::IsNullOrWhiteSpace($Prefix)) { $Prefix = Join-Path $env:USERPROFILE '.morehelm' }
    $script:PrefixPath = Get-ExistingDirectory $Prefix 'installation prefix'
    Assert-DedicatedPath $script:PrefixPath 'installation prefix'
    if ([string]::IsNullOrWhiteSpace($Source)) { $Source = Join-Path $script:PrefixPath 'src' }
    $script:SourcePath = Get-ExistingDirectory $Source 'source checkout'
    Assert-DedicatedPath $script:SourcePath 'source checkout'
    if ($script:PrefixPath -ieq $script:SourcePath) { throw 'Installation prefix and source checkout must be different directories.' }
    $prefixWithSeparator = $script:PrefixPath.TrimEnd([char[]]"\/") + [IO.Path]::DirectorySeparatorChar
    $sourceWithSeparator = $script:SourcePath.TrimEnd([char[]]"\/") + [IO.Path]::DirectorySeparatorChar
    if ($prefixWithSeparator.StartsWith($sourceWithSeparator, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Installation prefix must not be inside the source checkout.'
    }
    $legacyAppDir = Join-Path $script:SourcePath 'morehelm'
    if (Test-Path -LiteralPath (Join-Path $script:SourcePath 'apps\server\package.json') -PathType Leaf) {
        $script:AppDir = $script:SourcePath
    } elseif (Test-Path -LiteralPath (Join-Path $legacyAppDir 'apps\server\package.json') -PathType Leaf) {
        $script:AppDir = $legacyAppDir
    } else {
        throw "Server workspace not found under $($script:SourcePath) (expected apps\server\package.json or legacy morehelm\apps\server\package.json)."
    }
    $script:HubEnv = Join-Path $script:PrefixPath 'etc\hub.env'
    $script:BackupRoot = Join-Path $script:PrefixPath 'backups'
    if (Test-Path -LiteralPath $script:BackupRoot) {
        $backupItem = Get-Item -LiteralPath $script:BackupRoot -Force
        if ($backupItem.LinkType) { throw 'Backup directory must not be a symbolic link or junction.' }
    }
    $script:LockDir = Join-Path $script:PrefixPath '.update-lock'
    if (-not (Test-Path -LiteralPath (Join-Path $script:AppDir 'package.json') -PathType Leaf)) {
        throw "App not found at $($script:AppDir)."
    }
    if (-not (Test-Path -LiteralPath (Join-Path $script:AppDir 'package-lock.json') -PathType Leaf)) {
        throw "package-lock.json not found at $($script:AppDir)."
    }
    $script:GitExe = Get-ToolPath 'git.exe'
    if (-not $script:GitExe) { $script:GitExe = Get-ToolPath 'git' }
    if (-not $script:GitExe) { throw 'git was not found on PATH.' }

    $sourceTop = (& $script:GitExe -C $script:SourcePath rev-parse --show-toplevel 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $sourceTop) { throw '-Source is not a git checkout.' }
    $sourceTop = Get-ExistingDirectory "$sourceTop" 'git checkout root'
    if ($sourceTop -ine $script:SourcePath) { throw "-Source must be the git checkout root (found $sourceTop)." }
    $dirty = @(& $script:GitExe -C $script:SourcePath --no-optional-locks status --porcelain --untracked-files=all)
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect git status.' }
    if ($dirty.Count -gt 0) { throw 'Source checkout is not clean; commit/stash tracked and untracked changes before updating.' }
    $script:OldCommit = ((& $script:GitExe -C $script:SourcePath rev-parse --verify HEAD) | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $script:OldCommit) { throw 'Could not record the old commit.' }
    $script:OldBranch = ((& $script:GitExe -C $script:SourcePath symbolic-ref --quiet --short HEAD 2>$null) | Out-String).Trim()
    if (-not $NoPull -and -not $script:OldBranch -and -not $DryRun) {
        throw 'Cannot pull from a detached HEAD; check out a branch or use -NoPull.'
    }
    Write-Detail "old commit: $($script:OldCommit)"

    Find-NodeAndNpm $script:PrefixPath
    Read-HubEnvironment $script:HubEnv (Join-Path $script:PrefixPath 'data')
    $port = 0
    if (-not [int]::TryParse($script:EnvPort, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw 'PORT in hub.env must be between 1 and 65535.'
    }
    $script:HealthUrl = "http://127.0.0.1:$port/health"
    Set-DatabaseConfiguration

    Write-Step 'Planning update'
    Write-Detail "prefix: $($script:PrefixPath)"
    Write-Detail "source: $($script:SourcePath)"
    Write-Detail "app: $($script:AppDir)"
    Write-Detail "database backup mode: $($script:DatabaseKind)"
    if ($DryRun) { Write-Detail 'dry run: no files, checkout, or services will be changed' }

    Acquire-UpdateLock
    New-UpdateBackup
    Backup-HubEnvironment
    Backup-Database
    # Windows locks loaded native modules. Keep only the MoreHelm server
    # stopped through npm/build; the Open Terminal task is never touched.
    Stop-MoreHelmServer
    $script:RollbackNeeded = $true

    if ($NoPull) {
        Write-Step 'Skipping git pull (-NoPull)'
        $script:NewCommit = $script:OldCommit
    } else {
        Write-Step 'Fast-forwarding the source'
        Invoke-NativeInDirectory -Directory $script:SourcePath -File $script:GitExe -Arguments @('-C', $script:SourcePath, 'pull', '--ff-only') -Description 'git pull --ff-only'
        if ($DryRun) {
            $script:NewCommit = '<commit-after-fast-forward>'
        } else {
            $script:NewCommit = ((& $script:GitExe -C $script:SourcePath rev-parse --verify HEAD) | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or -not $script:NewCommit) { throw 'Could not record the new commit.' }
        }
    }
    Write-Detail "update target: $($script:NewCommit)"

    Build-MoreHelmApp
    Restart-MoreHelmServer
    if (-not (Wait-ForHealth $script:HealthUrl)) {
        throw "Updated server failed its health check at $($script:HealthUrl)."
    }
    if (-not $DryRun) {
        Add-Content -LiteralPath (Join-Path $script:BackupDir 'update.meta') -Value @("new_commit=$($script:NewCommit)", 'update_complete=1') -Encoding ASCII
    }
    $script:RollbackNeeded = $false
    try { Update-OpenTerminal } catch { Write-Warn "the Open Terminal update step failed: $($_.Exception.Message)" }
    try { Update-Agents } catch { Write-Warn "the Claude and Codex update step failed: $($_.Exception.Message)" }
    Write-Step 'Update complete'
    Write-Detail "healthy at $($script:HealthUrl)"
    Write-Detail "backup retained at $($script:BackupDir)"
} catch {
    $updateMessage = $_.Exception.Message
    if ($script:RollbackNeeded) {
        $script:RollbackNeeded = $false
        Invoke-UpdateRollback
        if ($script:RollbackSucceeded) {
            Write-Warn "update failed; rollback succeeded: $updateMessage"
        } else {
            Write-Warn "update failed and rollback needs manual attention: $updateMessage"
        }
    } else {
        if ($script:ServerStopped -and -not $DryRun) {
            try { Start-MoreHelmServer } catch { Write-Warn "server restart failed: $($_.Exception.Message)" }
        }
        Write-Host "    ERROR: $updateMessage" -ForegroundColor Red
    }
    exit 1
} finally {
    Release-UpdateLock
}
exit 0
