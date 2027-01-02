/**
 * Helpers for building injection-safe Windows PowerShell commands executed
 * over Open Terminal `/execute` or local Windows `spawn(..., { shell: false })`.
 *
 * All untrusted values MUST travel via process environment variables (`$env:*`)
 * and never be interpolated into the PowerShell script text. Encoding the
 * static script as UTF-16LE base64 (`-EncodedCommand`) avoids outer-shell
 * quoting mismatches whether the remote runner invokes `cmd.exe` or PowerShell.
 */

export function encodePowerShellScript(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function powerShellCommandArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellScript(script)]
}

export function powerShellCommandLine(script: string): string {
  return `powershell.exe ${powerShellCommandArgs(script).join(' ')}`
}

/**
 * Start a program with exactly these arguments. PowerShell 5.1's own `&` leaves
 * embedded quotes unescaped, which can split one value into several options.
 * The program inherits the console, so its output still reaches the caller.
 */
export const INVOKE_NATIVE_PS = [
  'function Invoke-Native([string]$File, [string[]]$Argv, [string]$InputText) {',
  '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
  '  $psi.FileName = $File',
  '  $psi.UseShellExecute = $false',
  `  $psi.Arguments = (@($Argv | ForEach-Object { '"' + (($_ -replace '(\\\\*)"', '$1$1\\"') -replace '(\\\\+)$', '$1$1') + '"' })) -join ' '`,
  "  $feed = $PSBoundParameters.ContainsKey('InputText')",
  '  $psi.RedirectStandardInput = $feed',
  // .NET Framework writes the console encoding's byte-order mark into redirected input.
  '  if ($feed) { try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { } }',
  '  $p = [System.Diagnostics.Process]::Start($psi)',
  '  if ($feed) { $p.StandardInput.Write($InputText); $p.StandardInput.Close() }',
  '  $p.WaitForExit()',
  '  return $p.ExitCode',
  '}',
].join('\n')
