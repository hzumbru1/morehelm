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
