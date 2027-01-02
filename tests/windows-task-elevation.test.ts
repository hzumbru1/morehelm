import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const PS1 = readFileSync(resolve(import.meta.dirname, '../scripts/install/install.ps1'), 'utf8').replace(/\r\n/g, '\n')
const builder = (): string => {
  const start = PS1.indexOf('function New-ElevatedTaskCommand')
  assert.ok(start >= 0, 'New-ElevatedTaskCommand not found')
  return PS1.slice(start, PS1.indexOf('\n}\n', start) + 3)
}
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
const hasShell = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0']).status === 0

describe('elevated scheduled-task registration', () => {
  it('runs nothing from a file that another program could rewrite first', () => {
    const start = PS1.indexOf('function Register-MoreHelmTask')
    const body = PS1.slice(start, PS1.indexOf('\nfunction ', start + 10))
    assert.match(body, /-Verb RunAs[^\n]*'-EncodedCommand'/)
    assert.doesNotMatch(body, /register-\{0\}\.ps1|'-File', \$helperPath/)
  })

  it('hands awkward values to the task unchanged', { skip: !hasShell }, () => {
    // Stubs stand in for the Windows cmdlets; the quotes are ones PowerShell treats as quotes.
    const script = `${builder()}
$values = @{ TaskName = 'MoreHelm Open Terminal'; Description = "Sam's ‘quoted’ \`$(bad) task"; Execute = 'C:\\Windows\\wscript.exe';
  Argument = '//B //Nologo "C:\\Program Files\\x.vbs"'; WorkingDirectory = 'C:\\Users\\A B'; Account = 'HOST\\alice' }
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) "$Argument|$WorkingDirectory" }
function New-ScheduledTaskTrigger { param([switch]$AtLogOn, $User, [switch]$AtStartup) 't' }
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) "$UserId|$RunLevel" }
function New-ScheduledTaskSettingsSet { 's' }
function Register-ScheduledTask { param($TaskName, $Description, $Action, $Trigger, $Principal, $Settings, [switch]$Force, $ErrorAction)
  [Console]::Out.WriteLine("$TaskName|$Description|$Action|$Principal") }
Invoke-Expression (New-ElevatedTaskCommand $values)`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const res = spawnSync(shell, ['-NoProfile', '-EncodedCommand', encoded], { encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(
      res.stdout.trim(),
      'MoreHelm Open Terminal|Sam\'s ‘quoted’ $(bad) task|//B //Nologo "C:\\Program Files\\x.vbs"|C:\\Users\\A B|HOST\\alice|Limited',
    )
  })
})
