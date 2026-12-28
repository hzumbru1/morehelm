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

test('both installers set up the OpenCode generation the hub is written for', () => {
  // `opencode-ai` is the 1.x package: it ignores the `providers` config the hub delivers.
  const versions = [INSTALL_PS1, INSTALL_SH].map((file) => {
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /opencode-ai/, file)
    assert.match(source, /@opencode\/cli/, file)
    return /(?:OpenCodeVersion|OPENCODE_VERSION) ?= ?['"]([^'"]+)['"]/.exec(source)?.[1]
  })
  assert.match(versions[0] ?? '', /^2\.\d+\.\d+$/)
  assert.equal(versions[0], versions[1])
})

test('install.sh plans Node.js and OpenCode for a device-only install', { skip: process.platform === 'win32' }, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'morehelm-agent-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const res = spawnSync('bash', [INSTALL_SH, '--mode', 'node', '--dry-run', '--prefix', join(home, 'o')], {
    encoding: 'utf8',
    timeout: 60_000,
    // A PATH without node or opencode, as on a new machine.
    env: { HOME: home, PATH: '/usr/bin:/bin', NO_COLOR: '1' },
  })
  const out = `${res.stdout}\n${res.stderr}`
  assert.equal(res.status, 0, out)
  assert.match(out, /@opencode\/cli@2\./, out)
})

test(
  'Windows: protected files are readable by the installing user and nobody else',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-acl-test-'))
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

test(
  'Windows: a machine without Node.js ends up with a working OpenCode',
  { skip: process.platform !== 'win32' || process.env.MOREHELM_TEST_DOWNLOADS !== '1' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-agent-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    const script = join(dir, 'check.ps1')
    writeFileSync(
      script,
      `param([string]$Installer, [string]$Root)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
$isTop = { param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }
foreach ($fn in $ast.FindAll($isTop, $false)) { . ([scriptblock]::Create($fn.Extent.Text)) }
$isPin = { param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -in '$MinimumNodeVersion', '$OpenCodeVersion' }
foreach ($pin in $ast.FindAll($isPin, $false)) { . ([scriptblock]::Create($pin.Extent.Text)) }
# Leave the real user PATH alone, and hide any Node.js this machine has.
function Add-UserPathEntry([string]$Directory) { $env:Path = "$Directory;$env:Path" }
$env:Path = "$env:SystemRoot\\System32;$env:SystemRoot;$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0"
$env:ProgramFiles = Join-Path $Root 'none'
\${env:ProgramFiles(x86)} = Join-Path $Root 'none'
$env:LOCALAPPDATA = Join-Path $Root 'local'
New-Item -ItemType Directory -Force -Path $Root, $env:LOCALAPPDATA | Out-Null
if (Find-NodeExe -RootPath $Root) { throw 'the test did not hide Node.js' }
if (-not (Install-OpenCode -RootPath $Root -NodePreference 'zip')) { throw 'Install-OpenCode reported failure' }
$exe = (Get-Content -LiteralPath (Join-Path $Root 'opencode-path.txt') -TotalCount 1).Trim()
Write-Output "installed: $(Invoke-NativeCapture $exe @('--version'))"
# A second run reuses it.
if ((Find-OpenCodeExe $Root) -ne $exe) { throw 'the second run would install again' }
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1, join(dir, 'root')],
      { encoding: 'utf8', timeout: 8 * 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /installed: .*2\.\d+\.\d+/)
  },
)

test('install.ps1 lets the hub through Windows Firewall to a device terminal', () => {
  const source = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(source, /New-NetFirewallRule/)
  assert.match(source, /\n\s*Add-TerminalFirewallRule -BindHost \$terminalBindHost/)
})

test(
  'Windows: the firewall rule admits only the tailnet, and an existing rule is never widened',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-firewall-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'check.ps1')
    // Runs the installer's own functions with the firewall cmdlets replaced, so nothing changes.
    writeFileSync(
      script,
      `param([string]$Installer)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
foreach ($name in 'Test-TailnetAddress', 'Get-HubTailnetAddress', 'Add-TerminalFirewallRule') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Write-Detail([string]$Text) { }
function Out-Line([string]$Text) { [Console]::Out.WriteLine($Text) }
function Write-Warn([string]$Text) { Out-Line "warn $Text" }
$script:admin = $true
$script:rules = @()
function Test-IsAdministrator { $script:admin }
function Get-NetFirewallRule { param($DisplayName) $script:rules }
function Get-NetFirewallPortFilter { param([Parameter(ValueFromPipeline)]$Rule) process { $Rule } }
function Get-NetFirewallAddressFilter { param([Parameter(ValueFromPipeline)]$Rule) process { $Rule } }
function Remove-NetFirewallRule { param($DisplayName) Out-Line 'removed'; $script:rules = @() }
function New-NetFirewallRule { param($DisplayName, $Direction, $Protocol, $LocalPort, $RemoteAddress, $Action) Out-Line "new $LocalPort $RemoteAddress" }
function Start-Process { Out-Line 'asked'; throw 'declined' }
function Run($case, $bind, $hub, [switch]$prompt) {
    Out-Line "case $case"
    Add-TerminalFirewallRule -BindHost $bind -Port 18080 -HubUrl $hub -CanPrompt:$prompt
}
Run 'loopback' '127.0.0.1' ''
Run 'lan' '192.168.1.5' ''
Run 'hub' '100.64.0.2' 'http://100.64.0.9:8787'
Run 'unknown-hub' '100.64.0.2' ''
$script:rules = @([pscustomobject]@{ LocalPort = '18080'; RemoteAddress = '100.64.0.9' })
Run 'same' '100.64.0.2' 'http://100.64.0.9:8787'
Run 'keep-narrow' '100.64.0.2' ''
Run 'moved' '100.64.0.2' 'http://100.64.0.10:8787'
$script:admin = $false
Run 'no-admin' '100.64.0.2' 'http://100.64.0.9:8787'
Run 'declined' '100.64.0.2' 'http://100.64.0.9:8787' -prompt
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1], {
      encoding: 'utf8',
      timeout: 60_000,
      env,
    })
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    const cases = Object.fromEntries(
      res.stdout.split(/^case /m).slice(1).map((block) => {
        const [name, ...lines] = block.trim().split(/\r?\n/)
        return [name, lines.join('\n')]
      }),
    )
    assert.equal(cases.loopback, '')
    assert.equal(cases.lan, '')
    assert.equal(cases.hub, 'new 18080 100.64.0.9')
    assert.equal(cases['unknown-hub'], 'new 18080 100.64.0.0/10')
    assert.equal(cases.same, '')
    assert.equal(cases['keep-narrow'], '')
    assert.equal(cases.moved, 'removed\nnew 18080 100.64.0.10')
    assert.match(cases['no-admin'] ?? '', /^warn .*New-NetFirewallRule .*-RemoteAddress 100\.64\.0\.9 /)
    assert.match(cases.declined ?? '', /^asked\nwarn /)
  },
)

test('install.ps1 installs git itself when the machine has none', () => {
  // Node mode needs the source checkout, so a new computer without git could not be set up at all.
  const source = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(source, /'install', '--id', 'Git\.Git'/)
  assert.match(source, /\$git = Install-Git/)
})

test("install.ps1 takes the port over from an Open Terminal that runs as uv's Python", () => {
  // uv's open-terminal.exe starts python.exe, and python is what listens on the port.
  const source = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(source, /\^python[\s\S]{0,200}Win32_Process[\s\S]{0,200}open-terminal/)
})
