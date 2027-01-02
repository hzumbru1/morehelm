/**
 * Cross-platform (POSIX + Windows PowerShell) shell command builders and
 * unsandboxed recursive-delete guards for `device-file-ops.ts`.
 *
 * Every path travels strictly via process environment variables (`$MH_*` / `$env:MH_*`)
 * and Windows commands use UTF-16LE `-EncodedCommand` so untrusted filenames never
 * enter command text.
 */
import { posix, win32 } from 'node:path'
import { ForbiddenError } from '../tenancy.js'
import { powerShellCommandLine } from './powershell.js'

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/

/** System trees: nothing inside them may be recursively deleted. */
const POSIX_PROTECTED_ROOTS = new Set([
  'bin', 'boot', 'dev', 'etc', 'lib', 'lib64', 'proc', 'sbin', 'sys', 'system', 'usr', 'applications', 'library',
])

/** These also hold projects and external drives, so only their immediate children are protected. */
const POSIX_SHARED_ROOTS = new Set(['opt', 'private', 'run', 'var', 'volumes'])

const WINDOWS_PROTECTED_ROOTS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
  'boot',
  'perflogs',
])

/**
 * Guard against catastrophic unsandboxed recursive deletes on both POSIX and Windows:
 * - Rejects unnormalized `.` or `..` segments directly.
 * - On Windows devices, rejects drive-less POSIX paths (`/Windows/System32`) that
 *   PowerShell would resolve against the current drive.
 * - Strips Windows drive letters (`C:`) before counting real directory depth.
 * - Blocks top-level directories, user home roots (`/Users/<name>`, `/home/<name>`,
 *   `C:\Users\<name>`), and OS system trees.
 */
export function assertSafeUnsandboxedRecursiveDelete(targetPath: string, isWindows = false): void {
  const hasDrive = WINDOWS_ABS_RE.test(targetPath)
  const effectiveWin = isWindows || hasDrive
  if (effectiveWin && !hasDrive) {
    throw new ForbiddenError('recursive delete on a Windows device requires a drive-qualified path')
  }
  const rawSegments = targetPath.split(/[\\/]/).filter(Boolean)
  if (rawSegments.some((seg) => seg === '.' || seg === '..')) {
    throw new ForbiddenError('path must not contain relative traversal segments')
  }
  const segments = hasDrive ? rawSegments.slice(1) : rawSegments
  if (segments.length < 2) {
    throw new ForbiddenError('refusing to recursively delete a top-level directory')
  }
  const first = (segments[0] ?? '').toLowerCase()
  if (effectiveWin) {
    if (WINDOWS_PROTECTED_ROOTS.has(first)) {
      throw new ForbiddenError('refusing to recursively delete inside a protected system directory')
    }
    if (first === 'users' && segments.length === 2) {
      throw new ForbiddenError('refusing to recursively delete a user home directory')
    }
  } else {
    const macEtc = first === 'private' && segments[1]?.toLowerCase() === 'etc'
    if (POSIX_PROTECTED_ROOTS.has(first) || macEtc || (POSIX_SHARED_ROOTS.has(first) && segments.length === 2)) {
      throw new ForbiddenError('refusing to recursively delete inside a protected system directory')
    }
    if ((first === 'users' || first === 'home') && segments.length === 2) {
      throw new ForbiddenError('refusing to recursively delete a user home directory')
    }
  }
}

export function normalizeCanonicalPath(raw: string, isWindows: boolean): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (isWindows) {
    const normalized = win32.normalize(trimmed)
    return /^[A-Za-z]:\\$/.test(normalized) ? normalized : normalized.replace(/\\+$/, '')
  }
  const normalized = posix.normalize(trimmed)
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '')
}

export function isCanonicalInsideRoot(realPath: string, realRoot: string, isWindows: boolean): boolean {
  if (!realPath || !realRoot) return false
  if (isWindows) {
    const p = realPath.toLowerCase()
    const r = realRoot.toLowerCase()
    const prefix = r.endsWith('\\') ? r : `${r}\\`
    return p === r || p.startsWith(prefix)
  }
  const prefix = realRoot === '/' ? '/' : `${realRoot}/`
  return realPath === realRoot || realPath.startsWith(prefix)
}

/**
 * Walk every path prefix from drive root to leaf resolving junctions/symlinks
 * (`ReparsePoint`) at every intermediate segment. Fails closed (`$null`) on
 * missing path, empty target, or >32 symlink hops.
 */
const WIN_RESOLVE_REAL_PS = [
  'function Resolve-Real([string]$P) {',
  '  $cur = [System.IO.Path]::GetFullPath($P)',
  '  for ($hop = 0; $hop -lt 32; $hop++) {',
  '    $root = [System.IO.Path]::GetPathRoot($cur)',
  '    if (-not $root) { return $null }',
  '    $rest = $cur.Substring($root.Length).Trim([char]92, [char]47)',
  '    if (-not $rest) { return $root }',
  '    $parts = $rest -split "[\\\\/]+"',
  '    $acc = $root',
  '    $redirected = $false',
  '    for ($i = 0; $i -lt $parts.Length; $i++) {',
  '      $acc = Join-Path $acc $parts[$i]',
  '      $item = Get-Item -LiteralPath $acc -Force -ErrorAction SilentlyContinue',
  '      if (-not $item) { return $null }',
  '      if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
  '        $t = $item.Target',
  '        if ($t -is [array]) { $t = $t[0] }',
  '        if (-not $t) { return $null }',
  '        $next = if ([System.IO.Path]::IsPathRooted($t)) { [System.IO.Path]::GetFullPath($t) } else { [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $acc) $t)) }',
  '        if ($i + 1 -lt $parts.Length) { $next = Join-Path $next (($parts[($i + 1)..($parts.Length - 1)]) -join "\\") }',
  '        $cur = [System.IO.Path]::GetFullPath($next)',
  '        $redirected = $true',
  '        break',
  '      }',
  '    }',
  '    if (-not $redirected) { return $cur }',
  '  }',
  '  return $null',
  '}',
].join('\n')

export function buildSandboxDirResolveCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'realpath -- "$MH_ROOT" "$MH_DIR"'
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    WIN_RESOLVE_REAL_PS,
    '$r = Resolve-Real $env:MH_ROOT',
    '$d = Resolve-Real $env:MH_DIR',
    'if (-not $r -or -not $d) { exit 1 }',
    'Write-Output $r',
    'Write-Output $d',
  ].join('\n')
  return powerShellCommandLine(script)
}

export function buildSandboxTargetCheckCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'if [ -L "$MH_TARGET" ]; then printf "%s\\n" "$MH_TARGET"; else realpath -- "$MH_TARGET"; fi'
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    WIN_RESOLVE_REAL_PS,
    '$item = Get-Item -LiteralPath $env:MH_TARGET -Force -ErrorAction SilentlyContinue',
    'if (-not $item) { exit 1 }',
    'if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
    '  Write-Output ([System.IO.Path]::GetFullPath($env:MH_TARGET))',
    '} else {',
    '  $r = Resolve-Real $env:MH_TARGET',
    '  if (-not $r) { exit 1 }',
    '  Write-Output $r',
    '}',
  ].join('\n')
  return powerShellCommandLine(script)
}

export function buildSymlinkCheckCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'if [ -L "$MH_TARGET" ]; then exit 18; fi'
  }
  // Do NOT wrap in Test-Path: Test-Path returns $false for dangling symlinks on Windows.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$item = Get-Item -LiteralPath $env:MH_TARGET -Force -ErrorAction SilentlyContinue',
    'if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 18 }',
    // Without this, a missing destination leaves $? false and PowerShell exits 1.
    'exit 0',
  ].join('\n')
  return powerShellCommandLine(script)
}

export function buildMkdirCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'if [ -e "$MH_TARGET" ] || [ -L "$MH_TARGET" ]; then exit 17; fi; mkdir -- "$MH_TARGET"'
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'if (Get-Item -LiteralPath $env:MH_TARGET -Force -ErrorAction SilentlyContinue) { exit 17 }',
    '[void](New-Item -ItemType Directory -Path $env:MH_TARGET -ErrorAction Stop)',
  ].join('\n')
  return powerShellCommandLine(script)
}

export function buildRenameCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'if [ ! -e "$MH_SRC" ] && [ ! -L "$MH_SRC" ]; then exit 44; fi; if [ -e "$MH_DST" ] || [ -L "$MH_DST" ]; then exit 17; fi; mv -- "$MH_SRC" "$MH_DST"'
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'if (-not (Get-Item -LiteralPath $env:MH_SRC -Force -ErrorAction SilentlyContinue)) { exit 44 }',
    'if (Get-Item -LiteralPath $env:MH_DST -Force -ErrorAction SilentlyContinue) { exit 17 }',
    'Move-Item -LiteralPath $env:MH_SRC -Destination $env:MH_DST -ErrorAction Stop',
  ].join('\n')
  return powerShellCommandLine(script)
}

export function buildRecursiveDeleteCommand(isWindows: boolean): string {
  if (!isWindows) {
    return 'if [ ! -e "$MH_TARGET" ] && [ ! -L "$MH_TARGET" ]; then exit 44; fi; rm -rf -- "$MH_TARGET"'
  }
  // PowerShell 5.1 Remove-Item -Recurse follows directory junctions/symlinks;
  // walk bottom-up and unlink reparse points directly without traversing them.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'function Remove-SafeTree([string]$P) {',
    '  $item = Get-Item -LiteralPath $P -Force -ErrorAction SilentlyContinue',
    '  if (-not $item) { return }',
    '  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
    '    if ($item.PSIsContainer) { [System.IO.Directory]::Delete($item.FullName, $false) } else { [System.IO.File]::Delete($item.FullName) }',
    '    return',
    '  }',
    '  if ($item.PSIsContainer) {',
    '    foreach ($child in (Get-ChildItem -LiteralPath $item.FullName -Force -ErrorAction Stop)) { Remove-SafeTree $child.FullName }',
    '    [System.IO.Directory]::Delete($item.FullName, $false)',
    '  } else {',
    '    [System.IO.File]::Delete($item.FullName)',
    '  }',
    '}',
    'if (-not (Get-Item -LiteralPath $env:MH_TARGET -Force -ErrorAction SilentlyContinue)) { exit 44 }',
    'Remove-SafeTree $env:MH_TARGET',
  ].join('\n')
  return powerShellCommandLine(script)
}
