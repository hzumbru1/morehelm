/**
 * Windows PowerShell 5.1 does not escape quotes when it starts a program, so one
 * value could become several options. Runs the real helper where PowerShell exists.
 */
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { buildDeviceGitCommand } from '../src/device/git-exec.js'
import { buildDeviceMcpPostCommand } from '../src/mcp-check.js'
import { INVOKE_NATIVE_PS, powerShellCommandArgs } from '../src/device/powershell.js'

const decode = (line: string) => Buffer.from(line.split(' ').at(-1)!, 'base64').toString('utf16le')
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
const hasShell = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0

describe('values handed to programs on a Windows device', () => {
  it('go through the quoting helper for git and curl', () => {
    const git = decode(buildDeviceGitCommand(['commit', '-m', 'say "hi"'], 'C:\\repo', { write: true }, true).command)
    expect(git).toContain("Invoke-Native 'git' $gitArgs")
    expect(git).not.toContain('& git')
    const curl = decode(buildDeviceMcpPostCommand(true))
    expect(curl).toContain("Invoke-Native 'curl.exe'")
    expect(curl).not.toContain('& curl.exe')
  })

  it.skipIf(!hasShell)('arrive as the same arguments and input', () => {
    const values = ['say "hi"', 'x" --output=stolen "', 'C:\\dir with space\\', '', 'a\\"b', '{"a":"b c"}', '$(no)']
    const echo =
      "let i='';process.stdin.on('data',(d)=>i+=d).on('end',()=>console.log(JSON.stringify({a:process.argv.slice(1),i})))"
    const script = [
      INVOKE_NATIVE_PS,
      `$values = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(values)).toString('base64')}')))`,
      `exit (Invoke-Native $env:NODE_BIN (@('-e', $env:ECHO) + $values) -InputText 'Authorization: t')`,
    ].join('\n')
    const res = spawnSync(shell, powerShellCommandArgs(script), {
      encoding: 'utf8',
      env: { ...process.env, NODE_BIN: process.execPath, ECHO: echo },
    })
    expect(res.status, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout.trim())).toEqual({ a: values, i: 'Authorization: t' })
  })
})
