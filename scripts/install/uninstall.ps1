<#
.SYNOPSIS
  MoreHelm unified uninstaller for Windows.

.DESCRIPTION
  Cleanly removes the MoreHelm Node background services (Open Terminal + Node Tunnel),
  the MoreHelm Desktop app, or both together. Automatically elevates via UAC only if an
  admin-owned Scheduled Task denies standard-user removal.

.EXAMPLE
  .\uninstall.ps1 -Scope node
  .\uninstall.ps1 -Scope app -Yes
  .\uninstall.ps1 -Scope all -Purge -Yes
#>
[CmdletBinding()]
param(
  [ValidateSet('node', 'app', 'all')]
  [string]$Scope,
  [string]$Prefix = (Join-Path $env:USERPROFILE '.morehelm'),
  [switch]$IncludeHub,
  [switch]$Purge,
  [switch]$Yes,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $Scope) {
  if ($Yes) {
    throw 'Specify -Scope node, app, or all when using -Yes.'
  }
  Write-Host 'What would you like to uninstall?'
  Write-Host '  1) Node service only (Open Terminal + Node Tunnel)'
  Write-Host '  2) Desktop app only (MoreHelm app)'
  Write-Host '  3) Both Node service and Desktop app'
  $choice = Read-Host 'Choose [1-3]'
  switch ($choice) {
    '1' { $Scope = 'node' }
    '2' { $Scope = 'app' }
    '3' { $Scope = 'all' }
    default { Write-Host 'Cancelled.'; exit 1 }
  }
}

if ($Purge) {
  $resolvedPrefix = [System.IO.Path]::GetFullPath($Prefix).TrimEnd('\')
  $resolvedHome = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')
  $rootDrive = [System.IO.Path]::GetPathRoot($resolvedPrefix).TrimEnd('\')
  if (-not $resolvedPrefix -or $resolvedPrefix -ieq $resolvedHome -or $resolvedPrefix -ieq $rootDrive) {
    throw "Refusing to purge unsafe prefix '$Prefix'."
  }
  if ($Scope -ne 'app' -and (Test-Path -LiteralPath $resolvedPrefix)) {
    if (-not (Test-Path -LiteralPath (Join-Path $resolvedPrefix 'etc'))) {
      throw "'$Prefix' does not look like a MoreHelm install; not purging it."
    }
    $hubData = (Test-Path -LiteralPath (Join-Path $resolvedPrefix 'etc\hub.env')) -or
      [bool](Get-ChildItem -LiteralPath (Join-Path $resolvedPrefix 'data') -Force -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($hubData -and -not $IncludeHub) {
      throw "'$Prefix' holds a hub's database and keys. Drop -Purge to keep them, or add -IncludeHub to delete the hub too."
    }
  }
}

if (-not $Yes -and -not $DryRun) {
  Write-Host "Plan: Scope=$Scope  Prefix=$Prefix  IncludeHub=$([bool]$IncludeHub)  Purge=$([bool]$Purge)"
  $confirm = Read-Host 'Continue? [y/N]'
  if ($confirm -notmatch '^(y|yes)$') {
    Write-Host 'Cancelled.'
    exit 0
  }
}

function Remove-MoreHelmTasksElevated {
  param([string[]]$TaskNames)
  if (-not $TaskNames -or $TaskNames.Count -eq 0) { return }
  $allowed = @('MoreHelm Node Tunnel', 'MoreHelm Open Terminal', 'MoreHelm Server')
  $safeNames = @($TaskNames | Where-Object { $allowed -contains $_ })
  if ($safeNames.Count -eq 0) { return }
  $quoted = ($safeNames | ForEach-Object { "'$_'" }) -join ', '
  $script = "foreach (`$name in @($quoted)) { Stop-ScheduledTask -TaskName `$name -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName `$name -Confirm:`$false -ErrorAction SilentlyContinue }"
  $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($script))
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded) -Verb RunAs -Wait -PassThru
  if ($proc.ExitCode -ne 0) {
    Write-Warning "Elevated task cleanup exited with code $($proc.ExitCode)."
  }
}

function Remove-MoreHelmNodeServices {
  Write-Host '==> Uninstalling MoreHelm Node service'
  $tasks = @('MoreHelm Node Tunnel', 'MoreHelm Open Terminal')
  if ($IncludeHub) {
    $tasks += 'MoreHelm Server'
  }

  $needsElevation = @()
  foreach ($taskName in $tasks) {
    if ($DryRun) {
      Write-Host "[dry-run] Stop & Unregister ScheduledTask '$taskName'"
      continue
    }
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $existing) { continue }
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    try {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
      Write-Host "Removed scheduled task '$taskName'"
    } catch {
      if ($_.Exception.Message -match 'Access is denied|PermissionDenied|0x80070005') {
        $needsElevation += $taskName
      } else {
        Write-Warning "Could not remove scheduled task '$taskName': $($_.Exception.Message)"
      }
    }
  }

  if ($needsElevation.Count -gt 0) {
    Write-Host "Requesting administrator elevation to remove admin-owned tasks: $($needsElevation -join ', ')"
    Remove-MoreHelmTasksElevated -TaskNames $needsElevation
  }

  if (-not $IncludeHub -and -not $DryRun) {
    $hubTask = Get-ScheduledTask -TaskName 'MoreHelm Server' -ErrorAction SilentlyContinue
    if ($hubTask) {
      Write-Host "Note: kept local Hub task 'MoreHelm Server'. Pass -IncludeHub to remove it too."
    }
  }

  # Remove Startup-folder VBS fallbacks created when Scheduled Task registration was unavailable.
  $startupDir = [Environment]::GetFolderPath('Startup')
  if ($startupDir) {
    $vbsNames = @('MoreHelm Node Tunnel.vbs', 'MoreHelm Open Terminal.vbs')
    if ($IncludeHub) { $vbsNames += 'MoreHelm Server.vbs' }
    foreach ($vbs in $vbsNames) {
      $vbsPath = Join-Path $startupDir $vbs
      if ($DryRun) {
        Write-Host "[dry-run] Remove-Item '$vbsPath'"
      } elseif (Test-Path -LiteralPath $vbsPath) {
        Remove-Item -LiteralPath $vbsPath -Force -ErrorAction SilentlyContinue
        Write-Host "Removed Startup shim '$vbsPath'"
      }
    }
  }

  # Stop lingering node-tunnel.mjs or open-terminal processes.
  if ($DryRun) {
    Write-Host '[dry-run] Stop lingering node-tunnel.mjs and open-terminal processes'
  } else {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.CommandLine -and $_.CommandLine.IndexOf("$Prefix\", [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
        $_.CommandLine -match '(node-tunnel\.mjs|open-terminal)'
      } |
      ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      }
  }

  if ($Purge) {
    if ($DryRun) {
      Write-Host "[dry-run] Remove-Item -Recurse -Force '$Prefix'"
    } elseif (Test-Path -LiteralPath $Prefix) {
      Remove-Item -LiteralPath $Prefix -Recurse -Force
      Write-Host "Removed $Prefix"
    }
  } else {
    Write-Host "Kept data directory $Prefix (pass -Purge to delete it)."
  }
}

function Remove-MoreHelmDesktopApp {
  Write-Host '==> Uninstalling MoreHelm Desktop app (Windows)'
  if ($DryRun) {
    Write-Host '[dry-run] Stop MoreHelm desktop process and run registered Windows uninstaller'
  } else {
    Get-Process -Name 'MoreHelm', 'morehelm-desktop' -ErrorAction SilentlyContinue |
      Stop-Process -Force -ErrorAction SilentlyContinue

    $uninstallKeys = @(
      'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    $entry = Get-ItemProperty $uninstallKeys -ErrorAction SilentlyContinue |
      Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'MoreHelm*' } |
      Select-Object -First 1

    if ($entry -and $entry.PSObject.Properties['UninstallString'] -and $entry.UninstallString) {
      $cmd = [string]$entry.UninstallString
      if ($cmd -match '^\s*"?([^"]+?\.exe)"?\s*(.*)$') {
        $exe = $Matches[1]
        $extra = $Matches[2].Trim()
        $exeArgs = if ($Yes -and $extra -notmatch '(^|\s)/S(\s|$)') { ("$extra /S").Trim() } else { $extra }
        Write-Host "Running desktop uninstaller: $exe"
        if ($exeArgs) {
          Start-Process -FilePath $exe -ArgumentList $exeArgs -Wait
        } else {
          Start-Process -FilePath $exe -Wait
        }
      } else {
        Write-Warning "Unrecognized UninstallString format: $cmd"
      }
    } else {
      Write-Host 'MoreHelm Desktop app is not registered in Windows Uninstall registry.'
    }
  }

  if ($Purge) {
    $appDirs = @(
      (Join-Path $env:LOCALAPPDATA 'dev.morehelm.desktop'),
      (Join-Path $env:APPDATA 'dev.morehelm.desktop')
    )
    foreach ($dir in $appDirs) {
      if ($DryRun) {
        Write-Host "[dry-run] Remove-Item -Recurse -Force '$dir'"
      } elseif (Test-Path -LiteralPath $dir) {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "Removed $dir"
      }
    }
  } else {
    Write-Host 'Kept Desktop app settings in %LOCALAPPDATA%\dev.morehelm.desktop (pass -Purge to delete).'
  }
}

switch ($Scope) {
  'node' { Remove-MoreHelmNodeServices }
  'app'  { Remove-MoreHelmDesktopApp }
  'all'  { Remove-MoreHelmNodeServices; Remove-MoreHelmDesktopApp }
}

Write-Host "MoreHelm uninstall complete (scope: $Scope)."
