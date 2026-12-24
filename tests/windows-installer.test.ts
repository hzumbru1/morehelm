import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_PS1 = join(REPO_ROOT, 'scripts/install/install.ps1')
const INSTALL_SH = join(REPO_ROOT, 'scripts/install/install.sh')

test('install.ps1 reads existing access rules through an API that exists', () => {
  // `$acl.AccessRules` is not a property: it yields $null, which crashed every install.
  assert.doesNotMatch(readFileSync(INSTALL_PS1, 'utf8'), /\.AccessRules\b/)
})

test('both installers say when OpenCode, which runs the agent, is missing', () => {
  for (const file of [INSTALL_PS1, INSTALL_SH]) {
    assert.match(readFileSync(file, 'utf8'), /npm install -g opencode-ai/, file)
  }
})

test(
  'Windows: protected files are readable by the installing user and nobody else',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'overseeker-acl-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const target = join(dir, 'secret.key')
    const script = join(dir, 'check.ps1')
    // Runs the installer's own functions, lifted out of the script by the PowerShell parser.
    writeFileSync(
      script,
      `param([string]$Installer, [string]$Target)
$ErrorActionPreference = 'Stop'
function Write-Detail([string]$Text) { }
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
foreach ($name in 'Protect-SecretFile', 'Write-ProtectedTextFile') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($fn.Extent.Text))
}
$sidType = [Security.Principal.SecurityIdentifier]
$everyone = New-Object Security.Principal.SecurityIdentifier 'S-1-1-0'
Set-Content -LiteralPath $Target -Value 'old'
$acl = Get-Acl -LiteralPath $Target
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $everyone, 'Read', 'Allow'))
Set-Acl -LiteralPath $Target -AclObject $acl
# An existing file and its backup, then an unchanged second run.
Write-ProtectedTextFile -Path $Target -Lines @('new')
Write-ProtectedTextFile -Path $Target -Lines @('new')
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($file in Get-ChildItem -LiteralPath (Split-Path $Target) -Filter 'secret.key*') {
    $result = Get-Acl -LiteralPath $file.FullName
    $sids = @($result.GetAccessRules($true, $true, $sidType) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (-not $result.AreAccessRulesProtected) { throw "$($file.Name) still inherits access" }
    if ($sids.Count -ne 1 -or $sids[0] -ne $me) { throw "$($file.Name) is open to: $($sids -join ', ')" }
    Write-Output "ok $($file.Name)"
}
if ((Get-Content -LiteralPath $Target -Raw).Trim() -ne 'new') { throw 'content was not written' }
`,
    )
    // PowerShell 7 (the CI shell) exports a module path Windows PowerShell 5.1 cannot load from.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1, target],
      { encoding: 'utf8', timeout: 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.equal(res.stdout.match(/^ok /gm)?.length, 2, res.stdout)
  },
)
