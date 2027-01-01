import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_PS1 = join(REPO_ROOT, 'scripts/install/install.ps1')
const UPDATE_PS1 = join(REPO_ROOT, 'scripts/update/update.ps1')
const INSTALL_SH = join(REPO_ROOT, 'scripts/install/install.sh')

test('install.ps1 reads existing access rules through an API that exists', () => {
  // `$acl.AccessRules` is not a property: it yields $null, which crashed every install.
  assert.doesNotMatch(readFileSync(INSTALL_PS1, 'utf8'), /\.AccessRules\b/)
})

test('Windows secret/backup ACL helpers apply DACL-only security without Get-Acl/Set-Acl', () => {
  // Round-tripping Get-Acl into Set-Acl on Windows PowerShell 5.1 attempts to
  // write Owner/SACL sections and fails with SeSecurityPrivilege on real hosts.
  for (const [label, filePath, fnName] of [
    ['install.ps1', INSTALL_PS1, 'Protect-SecretFile'],
    ['update.ps1', UPDATE_PS1, 'Protect-BackupItem'],
  ] as const) {
    const src = readFileSync(filePath, 'utf8')
    const fnMatch = new RegExp(`function ${fnName}[\\s\\S]*?\\r?\\n\\}`).exec(src)
    assert.ok(fnMatch, `${label} defines ${fnName}`)
    const body = fnMatch[0]
    assert.doesNotMatch(body, /\bGet-Acl\b/, `${label} ${fnName} must not use Get-Acl`)
    assert.doesNotMatch(body, /\bSet-Acl\b/, `${label} ${fnName} must not use Set-Acl`)
    assert.match(body, /FileSecurity/, `${label} ${fnName} constructs a fresh DACL-only FileSecurity`)
    assert.match(
      body,
      /Security\.AccessControl\.FileSystemRights/,
      `${label} ${fnName} uses Security.AccessControl.FileSystemRights`,
    )
    assert.doesNotMatch(
      body,
      /Security\.Principal\.(FileSystemRights|InheritanceFlags|PropagationFlags|AccessControlType)/,
      `${label} ${fnName} must not use invalid Security.Principal namespace for ACL enums`,
    )
    assert.match(body, /SetAccessControl\(/, `${label} ${fnName} applies DACL via SetAccessControl`)
    assert.match(
      body,
      /'System\.IO\.FileSystemAclExtensions'\s+-as\s+\[type\]/,
      `${label} ${fnName} checks FileSystemAclExtensions safely for PS 5.1 + PS 7`,
    )
  }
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
function New-NetFirewallRule { param($DisplayName, $Direction, $Protocol, $LocalPort, $RemoteAddress, $Action, $Profile) Out-Line "new $LocalPort $RemoteAddress" }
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

test('install.ps1 is ASCII-only (after optional UTF-8 BOM) for Windows PowerShell 5.1', () => {
  const raw = readFileSync(INSTALL_PS1)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  const body = hasBom ? raw.subarray(3) : raw
  const nonAscii = [...body].filter((byte) => byte > 0x7f)
  assert.deepEqual(nonAscii, [], 'install.ps1 body must stay ASCII-only for Windows PowerShell 5.1')
})

test('install.ps1 supports -AcceptAll (-InstallAll) single upfront admin batch while keeping runtime user-scoped', () => {
  const source = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(source, /\[Alias\('InstallAll'\)\]\s*\r?\n\s*\[switch\]\$AcceptAll/)
  assert.match(source, /function Find-TailscaleIpv4\b/)
  assert.match(source, /function Get-TerminalFirewallRulePlan\b/)
  assert.match(source, /function Get-AdminPrerequisitePlan\b/)
  assert.match(source, /function Build-AdminBatchScript\b/)
  assert.match(source, /function Invoke-AdminPrerequisites\b/)

  // Tailscale IPv4 detection must handle Windows ARM64/WOW64 paths, Get-NetIPAddress fallback, and exclude reserved IPs.
  assert.match(source, /ProgramW6432/)
  assert.match(source, /ProgramFiles\(x86\)/)
  assert.match(source, /Get-NetIPAddress/)
  assert.match(source, /100\.100\.100\.100/)
  assert.match(source, /100\.100\.100\.200/)

  // Get-AdminPrerequisitePlan must emit flat step objects (never return ,@($steps), which double-wraps under @(...)).
  const planStart = source.indexOf('function Get-AdminPrerequisitePlan')
  const batchStart = source.indexOf('function Build-AdminBatchScript')
  assert.ok(planStart >= 0 && batchStart > planStart)
  const planFn = source.slice(planStart, batchStart)
  assert.doesNotMatch(planFn, /return\s+,@\(/)

  // Build-AdminBatchScript must strictly scope elevated actions to machine-wide Git, Node.js, and the Tailscale firewall rule (-Profile Any).
  const batchEnd = source.indexOf('function Invoke-AdminPrerequisites')
  assert.ok(batchStart >= 0 && batchEnd > batchStart, 'Build-AdminBatchScript must precede Invoke-AdminPrerequisites')
  const batchFn = source.slice(batchStart, batchEnd)
  assert.match(batchFn, /Git\.Git/)
  assert.match(batchFn, /OpenJS\.NodeJS\.LTS/)
  assert.match(batchFn, /--scope machine/)
  assert.match(batchFn, /New-NetFirewallRule[^\r\n]*-Profile Any/)
  assert.doesNotMatch(batchFn, /@opencode\/cli|open-terminal\.exe|Install-Uv|Register-ScheduledTask|USERPROFILE/)

  // Inline admin winget installs must also pass --scope machine so separate-Admin installs stay machine-wide.
  const invokeAdminEnd = source.indexOf('function Get-CommandPath')
  assert.ok(invokeAdminEnd > batchEnd)
  const invokeAdminFn = source.slice(batchEnd, invokeAdminEnd)
  assert.match(invokeAdminFn, /'--id', 'Git\.Git', '--exact', '--scope', 'machine'/)
  assert.match(invokeAdminFn, /AttemptedStepIds\s*=/)
  assert.match(source, /function Install-NodeWithWinget[\s\S]{0,450}'--scope', 'machine'/)

  // Invoke-Install must call Invoke-AdminPrerequisites up front when -AcceptAll is set, respecting -DryRun,
  // and must never re-prompt UAC for git or winget Node when the upfront batch already attempted them.
  const invokeInstall = source.slice(source.indexOf('function Invoke-Install'))
  const adminBatchCall = invokeInstall.indexOf('Invoke-AdminPrerequisites')
  const gitCheckStep = invokeInstall.indexOf("Write-Step 'Checking git'")
  assert.ok(adminBatchCall >= 0 && gitCheckStep > adminBatchCall, 'Invoke-AdminPrerequisites must run before Checking git')
  assert.match(invokeInstall, /Invoke-AdminPrerequisites[\s\S]{0,550}-PlanOnly:\$DryRun/)
  assert.match(invokeInstall, /\$gitAttemptedUpfront\s*=\s*\$adminBatch\.Attempted\s*-and\s*\(\$adminBatch\.AttemptedStepIds\s*-contains\s*'git'\)/)
  assert.match(invokeInstall, /if \(-not \$git -and -not \$gitAttemptedUpfront\) \{ \$git = Install-Git \}/)
  assert.match(invokeInstall, /\$nodeAttemptedUpfront\s*=\s*\$adminBatch\.Attempted\s*-and\s*\(\$adminBatch\.AttemptedStepIds\s*-contains\s*'node'\)/)
  assert.match(invokeInstall, /Install-Node -RootPath \$root -Preference \$NodeInstall -SkipWinget:\$nodeAttemptedUpfront/)
  assert.match(invokeInstall, /Install-OpenCode -RootPath \$root -NodePreference \$NodeInstall -SkipWingetNode:\$nodeAttemptedUpfront/)

  // README must document -AcceptAll / -InstallAll accurately.
  const readme = readFileSync(join(REPO_ROOT, 'scripts/install/README.md'), 'utf8')
  assert.match(readme, /-AcceptAll/)
  assert.match(readme, /-InstallAll/)

  // FirstRunWizard must pass -AcceptAll in the Windows command, keep browser unix copy OS-neutral,
  // pass sandboxNetwork, and reference the macOS setup log path on timeout.
  const wizard = readFileSync(join(REPO_ROOT, 'apps/web/src/components/FirstRunWizard.tsx'), 'utf8')
  assert.match(wizard, /-Mode node -Hub \$\{cleanHub\} -PairCode \$\{pairing\.code\} -AcceptAll/)
  assert.match(wizard, /sandboxNetwork:/)
  assert.match(wizard, /pairing && pairOsTab === 'windows'/)
  assert.match(wizard, /~\/Library\/Caches\/dev\.morehelm\.desktop\/setup\/install\.log/)
})

test('PowerShell parser accepts install.ps1 when pwsh or powershell.exe is available', (t) => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
  const parserProgram = [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:MOREHELM_INSTALL_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')
  const env = Object.fromEntries(
    Object.entries({ ...process.env, MOREHELM_INSTALL_PS1: INSTALL_PS1 }).filter(
      ([key]) => key.toLowerCase() !== 'psmodulepath',
    ),
  )
  const res = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', parserProgram], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  if (res.error && (res.error as NodeJS.ErrnoException).code === 'ENOENT') {
    t.skip(`${shell} is not available; run the PowerShell parser check on Windows or with pwsh installed`)
    return
  }
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
})

test(
  'Windows: Invoke-AdminPrerequisites batches Git, Node, and Firewall into one UAC prompt (or inline when admin, none on dry-run)',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-admin-batch-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'check.ps1')
    writeFileSync(
      script,
      `param([string]$Installer)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
foreach ($name in @(
    'Test-TailnetAddress',
    'Get-HubTailnetAddress',
    'Find-TailscaleIpv4',
    'Get-TerminalFirewallRulePlan',
    'Get-AdminPrerequisitePlan',
    'Build-AdminBatchScript',
    'Invoke-AdminPrerequisites',
    'Install-Node'
)) {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing function $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Out-Line([string]$Text) { [Console]::Out.WriteLine($Text) }
function Write-Detail([string]$Text) { }
function Write-Plan([string]$Text) { Out-Line "plan $Text" }
function Write-Warn([string]$Text) { Out-Line "warn $Text" }
function Update-ProcessPath { }
$script:isAdmin = $false
$script:hasGit = $false
$script:hasNode = $false
$script:hasOpenCode = $false
$script:hasWinget = $true
$script:fwRules = @()
$script:runAsCount = 0
$script:declineRunAs = $false
$script:inlineCalls = @()
$script:zipNodeCalls = 0
function Test-IsAdministrator { $script:isAdmin }
function Find-GitExe { if ($script:hasGit) { 'C:\\Program Files\\Git\\cmd\\git.exe' } else { $null } }
function Find-NodeExe([string]$RootPath) { if ($script:hasNode) { [pscustomobject]@{ Exe = 'C:\\Program Files\\nodejs\\node.exe'; Version = [version]'24.11.0' } } else { $null } }
function Find-OpenCodeExe([string]$RootPath) { if ($script:hasOpenCode) { 'C:\\Users\\alice\\.morehelm\\opencode\\opencode.exe' } else { $null } }
function Get-CommandPath([string]$Name) { if ($Name -eq 'winget.exe' -and $script:hasWinget) { 'C:\\Windows\\winget.exe' } else { $null } }
function Get-NetFirewallRule { param($DisplayName) $script:fwRules }
function Get-NetFirewallPortFilter { param([Parameter(ValueFromPipeline)]$Rule) process { $Rule } }
function Get-NetFirewallAddressFilter { param([Parameter(ValueFromPipeline)]$Rule) process { $Rule } }
function Remove-NetFirewallRule { param($DisplayName) $script:inlineCalls += 'fw-remove'; $script:fwRules = @() }
function New-NetFirewallRule { param($DisplayName, $Direction, $Protocol, $LocalPort, $RemoteAddress, $Action, $Profile) $script:inlineCalls += ("fw-new:{0}:{1}:{2}" -f $LocalPort, $RemoteAddress, $Profile) }
function Invoke-NativeCommand([string]$Exe, [string[]]$Arguments) { $script:inlineCalls += ("native:" + ($Arguments -join ' ')); $global:LASTEXITCODE = 0 }
function Install-NodeWithWinget { $script:inlineCalls += 'node-winget' }
function Install-NodeFromZip([string]$RootPath) { $script:zipNodeCalls++; $script:hasNode = $true }
function Start-Process {
    param($FilePath, $Verb, [switch]$Wait, [switch]$PassThru, $ArgumentList)
    $script:runAsCount++
    if ($script:declineRunAs) { throw 'The operation was canceled by the user.' }
    $encIdx = [Array]::IndexOf($ArgumentList, '-EncodedCommand')
    $decoded = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($ArgumentList[$encIdx + 1]))
    Out-Line ("runas-git=" + ($decoded -match 'Git\.Git'))
    Out-Line ("runas-node=" + ($decoded -match 'OpenJS\.NodeJS\.LTS'))
    Out-Line ("runas-scope-machine=" + ($decoded -match '--scope machine'))
    Out-Line ("runas-fw=" + ($decoded -match 'New-NetFirewallRule.*100\.64\.0\.9'))
    Out-Line ("runas-no-agent=" + ($decoded -notmatch '@opencode/cli|open-terminal\.exe|Register-ScheduledTask'))
    return [pscustomobject]@{ ExitCode = 0 }
}

# Case 1: Dry-run with all 3 missing -> plans all 3, 0 UAC prompts.
Out-Line 'case dryrun'
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787' -PlanOnly
Out-Line "runas=$($script:runAsCount) steps=$($r.Steps.Count)"

# Case 2: Non-admin with all 3 missing -> exactly ONE UAC prompt covering Git + Node + Firewall.
Out-Line 'case single-uac'
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787'
Out-Line "runas=$($script:runAsCount) attempted=$($r.Attempted) declined=$($r.Declined) ok=$($r.Succeeded) ids=$($r.AttemptedStepIds -join ',')"

# Case 3: NodeInstall=zip excludes Node from the admin batch.
Out-Line 'case zip-node'
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'zip' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787'
Out-Line "runas=$($script:runAsCount) ids=$(($r.Steps | ForEach-Object { $_.Id }) -join ',')"

# Case 4: Already Administrator -> runs all 3 inline with 0 UAC prompts.
Out-Line 'case already-admin'
$script:isAdmin = $true
$script:runAsCount = 0
$script:inlineCalls = @()
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787'
Out-Line "runas=$($script:runAsCount) ok=$($r.Succeeded) inline=$($script:inlineCalls -join '|')"

# Case 5: Everything already satisfied -> 0 UAC prompts.
Out-Line 'case satisfied'
$script:isAdmin = $false
$script:hasGit = $true
$script:hasNode = $true
$script:fwRules = @([pscustomobject]@{ LocalPort = '18080'; RemoteAddress = '100.64.0.9' })
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787'
Out-Line "runas=$($script:runAsCount) attempted=$($r.Attempted) steps=$($r.Steps.Count)"

# Case 6: Declined UAC -> Declined=$true, AttemptedStepIds recorded, no throw.
Out-Line 'case declined'
$script:hasGit = $false
$script:declineRunAs = $true
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787'
Out-Line "runas=$($script:runAsCount) attempted=$($r.Attempted) declined=$($r.Declined) ok=$($r.Succeeded) ids=$($r.AttemptedStepIds -join ',')"

# Case 7: Install-Node -SkipWinget never re-invokes winget (throws on 'winget', falls back to zip on 'auto').
Out-Line 'case skip-winget'
$script:isAdmin = $true
$script:hasNode = $false
$script:inlineCalls = @()
$script:zipNodeCalls = 0
$wingetThrew = $false
try { [void](Install-Node -RootPath 'C:\\Users\\alice\\.morehelm' -Preference 'winget' -SkipWinget) } catch { $wingetThrew = $true }
$autoRes = Install-Node -RootPath 'C:\\Users\\alice\\.morehelm' -Preference 'auto' -SkipWinget
Out-Line "wingetThrew=$wingetThrew zipCalls=$($script:zipNodeCalls) wingetCalls=$(@($script:inlineCalls | Where-Object { $_ -eq 'node-winget' }).Count) autoExe=$($null -ne $autoRes)"

# Case 8: Non-interactive session (-CanPrompt $false) skips UAC without crashing.
Out-Line 'case non-interactive'
$script:isAdmin = $false
$script:hasGit = $false
$script:declineRunAs = $false
$script:runAsCount = 0
$r = Invoke-AdminPrerequisites -RootPath 'C:\\Users\\alice\\.morehelm' -IsHub $false -LocalSource $false -ServerTaskExists $false -SandboxMode 'none' -NodePreference 'auto' -TerminalBindHost '100.64.0.2' -TerminalPort 18080 -HubUrl 'http://100.64.0.9:8787' -CanPrompt $false
Out-Line "runas=$($script:runAsCount) attempted=$($r.Attempted) declined=$($r.Declined) ok=$($r.Succeeded)"

# Case 9: Existing disabled, block, or Private-only firewall rule still triggers UAC; https://*.ts.net fallback uses 100.64.0.0/10.
Out-Line 'case fw-strict-rules'
$script:fwRules = @([pscustomobject]@{ LocalPort = '18080'; RemoteAddress = '100.64.0.9'; Enabled = 'False'; Direction = 'Inbound'; Action = 'Allow'; Profile = 'Any' })
$fwDisabled = Get-TerminalFirewallRulePlan -BindHost '100.64.0.2' -Port 18080 -HubUrl 'http://100.64.0.9:8787'
$script:fwRules = @([pscustomobject]@{ LocalPort = '18080'; RemoteAddress = '100.64.0.9'; Enabled = 'True'; Direction = 'Inbound'; Action = 'Allow'; Profile = 'Private' })
$fwPrivateOnly = Get-TerminalFirewallRulePlan -BindHost '100.64.0.2' -Port 18080 -HubUrl 'http://100.64.0.9:8787'
$script:fwRules = @()
$fwHttpsFallback = Get-TerminalFirewallRulePlan -BindHost '100.64.0.2' -Port 18080 -HubUrl 'https://nonexistent-hub.invalid'
Out-Line ("disabled=$($null -ne $fwDisabled) privateOnly=$($null -ne $fwPrivateOnly) httpsRemote=$($fwHttpsFallback.RemoteAddress)")

# Case 10: Find-TailscaleIpv4 falls back to Get-NetIPAddress preferring Tailscale interface and rejects MagicDNS/IMDS.
Out-Line 'case tailscale-detect'
$script:hasWinget = $false
$env:ProgramFiles = 'C:\\NoSuchDir'
$env:ProgramW6432 = 'C:\\NoSuchDir'
\${env:ProgramFiles(x86)} = 'C:\\NoSuchDir'
$env:LOCALAPPDATA = 'C:\\NoSuchDir'
function Get-NetIPAddress {
    param($AddressFamily)
    return @(
        [pscustomobject]@{ IPAddress = '100.100.100.100'; InterfaceAlias = 'Tailscale' },
        [pscustomobject]@{ IPAddress = '100.100.100.200'; InterfaceAlias = 'Tailscale' },
        [pscustomobject]@{ IPAddress = '100.64.12.34'; InterfaceAlias = 'Ethernet' },
        [pscustomobject]@{ IPAddress = '100.77.8.9'; InterfaceAlias = 'Tailscale' }
    )
}
$foundTs = Find-TailscaleIpv4
$cmdMeta = Get-Command -Name $Installer -ErrorAction SilentlyContinue
$hasAcceptAllParam = [bool]($cmdMeta -and $cmdMeta.Parameters.ContainsKey('AcceptAll'))
Out-Line "ts=$foundTs magicDns=$(Test-TailnetAddress '100.100.100.100') imds=$(Test-TailnetAddress '100.100.100.200') wrapperDetectsAcceptAll=$hasAcceptAllParam"
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1],
      { encoding: 'utf8', timeout: 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    const cases = Object.fromEntries(
      res.stdout
        .split(/^case /m)
        .slice(1)
        .map((block) => {
          const [name, ...lines] = block.trim().split(/\r?\n/)
          return [name, lines.join('\n')]
        }),
    )
    assert.match(cases.dryrun ?? '', /runas=0 steps=3/)
    assert.match(cases.dryrun ?? '', /Git\.Git/)
    assert.match(cases.dryrun ?? '', /OpenJS\.NodeJS\.LTS/)
    assert.match(cases.dryrun ?? '', /MoreHelm Open Terminal/)
    assert.match(cases['single-uac'] ?? '', /runas-git=True/)
    assert.match(cases['single-uac'] ?? '', /runas-node=True/)
    assert.match(cases['single-uac'] ?? '', /runas-scope-machine=True/)
    assert.match(cases['single-uac'] ?? '', /runas-fw=True/)
    assert.match(cases['single-uac'] ?? '', /runas-no-agent=True/)
    assert.match(cases['single-uac'] ?? '', /runas=1 attempted=True declined=False ok=True ids=git,node,firewall/)
    assert.match(cases['zip-node'] ?? '', /runas=1 ids=git,firewall/)
    assert.match(cases['already-admin'] ?? '', /runas=0 ok=True/)
    assert.match(cases['already-admin'] ?? '', /Git\.Git --exact --scope machine/)
    assert.match(cases['already-admin'] ?? '', /node-winget/)
    assert.match(cases['already-admin'] ?? '', /fw-new:18080:100\.64\.0\.9:Any/)
    assert.match(cases.satisfied ?? '', /runas=0 attempted=False steps=0/)
    assert.match(cases.declined ?? '', /runas=1 attempted=True declined=True ok=False ids=git/)
    assert.match(cases['skip-winget'] ?? '', /wingetThrew=True zipCalls=1 wingetCalls=0 autoExe=True/)
    assert.match(cases['non-interactive'] ?? '', /runas=0 attempted=True declined=True ok=False/)
    assert.match(cases['fw-strict-rules'] ?? '', /disabled=True privateOnly=True httpsRemote=100\.64\.0\.0\/10/)
    assert.match(cases['tailscale-detect'] ?? '', /ts=100\.77\.8\.9 magicDns=False imds=False wrapperDetectsAcceptAll=True/)
  },
)

const WINDOWS_TASK_PS1 = join(REPO_ROOT, 'scripts/install/windows-task.ps1')

test('windows-task.ps1 is ASCII-only (after optional UTF-8 BOM) and exposes a safe interactive Open Terminal tray icon', () => {
  const raw = readFileSync(WINDOWS_TASK_PS1)
  const hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
  const body = hasBom ? raw.subarray(3) : raw
  const nonAscii = [...body].filter((byte) => byte > 0x7f)
  assert.deepEqual(nonAscii, [], 'windows-task.ps1 body must stay ASCII-only for Windows PowerShell 5.1')

  const source = raw.toString('utf8')
  assert.match(source, /function Test-WindowsLightTaskbar\b/)
  assert.match(source, /SystemUsesLightTheme/)
  assert.match(source, /function New-OpenTerminalTrayIcon\b/)
  assert.match(source, /function Stop-ProcessTree\b/)
  assert.match(source, /System\.Windows\.Forms\.NotifyIcon/)
  assert.match(source, /\[Environment\]::UserInteractive/)
  assert.match(source, /MoreHelm Open Terminal - Running/)
  assert.match(source, /View log/)
  assert.match(source, /Stop Open Terminal/)
  assert.match(source, /terminal\.stop/)
  assert.match(source, /\$notifyIcon\.Visible = \$false/)
  assert.match(source, /\$notifyIcon\.Dispose\(\)/)
  // Must NOT invoke Add-Type with inline C# (-TypeDefinition) so enterprise WDAC/AppLocker stays happy.
  assert.doesNotMatch(source, /-TypeDefinition/)
  // Must encode an uncompressed 32-bit DIB ICO (BITMAPINFOHEADER + BGRA XOR + 1-bpp AND mask),
  // NOT a PNG-in-ICO frame, because Windows PowerShell 5.1 (.NET Framework 4.5-compat) crashes
  // in System.Drawing.Icon.ToBitmap() on PNG-compressed ICO frames.
  assert.doesNotMatch(source, /ImageFormat\]::Png/)
  assert.match(source, /BITMAPINFOHEADER/)
  // Must pass -EnableTray only for the terminal role, not server role.
  const serverStart = source.indexOf('function Invoke-ServerRole')
  const terminalStart = source.indexOf('function Invoke-TerminalRole')
  assert.ok(serverStart >= 0 && terminalStart > serverStart)
  assert.doesNotMatch(source.slice(serverStart, terminalStart), /-EnableTray/)
  assert.match(source.slice(terminalStart), /-EnableTray/)
})

test('PowerShell parser accepts windows-task.ps1 and builds dark/light tray icons cleanly when on Windows', (t) => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh'
  const env = Object.fromEntries(
    Object.entries({ ...process.env, MOREHELM_TASK_PS1: WINDOWS_TASK_PS1 }).filter(
      ([key]) => key.toLowerCase() !== 'psmodulepath',
    ),
  )
  const parserProgram = [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:MOREHELM_TASK_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')
  const parseRes = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', parserProgram], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  if (parseRes.error && (parseRes.error as NodeJS.ErrnoException).code === 'ENOENT') {
    t.skip(`${shell} is not available; run the PowerShell parser check on Windows or with pwsh installed`)
    return
  }
  assert.equal(parseRes.status, 0, `${parseRes.stdout}\n${parseRes.stderr}`)

  if (process.platform !== 'win32') return

  const dir = mkdtempSync(join(tmpdir(), 'morehelm-task-tray-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'check.ps1')
  writeFileSync(
    script,
    `param([string]$TaskScript)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$ast = [Management.Automation.Language.Parser]::ParseFile($TaskScript, [ref]$null, [ref]$null)
foreach ($name in 'Test-WindowsLightTaskbar', 'New-OpenTerminalTrayIcon') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing function $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}
$darkIcon = New-OpenTerminalTrayIcon -LightTaskbar $false
$lightIcon = New-OpenTerminalTrayIcon -LightTaskbar $true
try {
    $darkBmp = $darkIcon.ToBitmap()
    $lightBmp = $lightIcon.ToBitmap()
    try {
        $hasWhite = $false
        $hasDark = $false
        $hasTransparent = $false
        for ($x = 0; $x -lt $darkBmp.Width; $x++) {
            for ($y = 0; $y -lt $darkBmp.Height; $y++) {
                $p1 = $darkBmp.GetPixel($x, $y)
                if ($p1.A -eq 0) { $hasTransparent = $true }
                if ($p1.A -gt 200 -and $p1.R -ge 240 -and $p1.G -ge 240 -and $p1.B -ge 240) { $hasWhite = $true }
                $p2 = $lightBmp.GetPixel($x, $y)
                if ($p2.A -gt 200 -and $p2.R -le 40 -and $p2.G -le 40 -and $p2.B -le 40) { $hasDark = $true }
            }
        }
        $themeBool = Test-WindowsLightTaskbar
        [Console]::Out.WriteLine("sizes=$($darkIcon.Width)x$($darkIcon.Height),$($lightIcon.Width)x$($lightIcon.Height) white=$hasWhite dark=$hasDark transparent=$hasTransparent themeType=$($themeBool.GetType().Name)")
    } finally {
        $darkBmp.Dispose()
        $lightBmp.Dispose()
    }
} finally {
    $darkIcon.Dispose()
    $lightIcon.Dispose()
}
`,
  )
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, WINDOWS_TASK_PS1], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /sizes=32x32,32x32 white=True dark=True transparent=True themeType=Boolean/)
})

test('agents.ps1 and install.ps1 support Gemini CLI (--acp) with -WithGemini and stay ASCII-only', () => {
  const agentsPs1Path = join(REPO_ROOT, 'scripts/install/agents.ps1')
  const agentsRaw = readFileSync(agentsPs1Path)
  const agentsNonAscii = [...agentsRaw].filter((byte) => byte > 0x7f)
  assert.deepEqual(agentsNonAscii, [], 'agents.ps1 must stay ASCII-only for Windows PowerShell 5.1')

  const agentsSource = agentsRaw.toString('utf8')
  const installSource = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(installSource, /\[switch\]\$WithGemini/)
  assert.match(installSource, /-WithGemini:\$WithGemini/)
  assert.match(agentsSource, /\[switch\]\$WithGemini/)
  assert.match(agentsSource, /Find-AgentCli\s+'gemini'/)
  assert.match(agentsSource, /\$agents\.Remove\('gemini'\)/)
  assert.match(agentsSource, /@google\/gemini-cli/)
  assert.match(agentsSource, /--acp/)
  // Windows global npm installs produce a `.cmd` shim; resolve its JS bundle so node.exe runs directly.
  assert.match(agentsSource, /\$gemini\s+-like\s+'\*\.cmd'/)
  assert.match(agentsSource, /node_modules\\@google\\gemini-cli\\bundle\\gemini\.js/)
  assert.match(agentsSource, /\$\(& \$quoted \$Node\) \$\(& \$quoted \$geminiJs\) --acp/)
})

test('agents.ps1 and windows-task.ps1 resolve Claude .cmd shims to cli.js/.exe instead of exporting raw .cmd to CLAUDE_CODE_EXECUTABLE', () => {
  const agentsSource = readFileSync(join(REPO_ROOT, 'scripts/install/agents.ps1'), 'utf8')
  const taskSource = readFileSync(WINDOWS_TASK_PS1, 'utf8')

  // Both scripts must resolve npm `.cmd`/`.bat` shims so Node.js never hits spawn EINVAL.
  assert.match(agentsSource, /function Resolve-ClaudeExecutable\b/)
  assert.match(agentsSource, /@anthropic-ai\\claude-code\\cli\.js/)
  assert.match(agentsSource, /UTF8Encoding\s+\$false|UTF8Encoding\(\$false\)/)
  assert.match(taskSource, /function Resolve-ClaudeExecutable\b/)
  assert.match(taskSource, /@anthropic-ai\\claude-code\\cli\.js/)
  assert.match(taskSource, /function Find-GitBashExecutable\b/)
  assert.match(taskSource, /CLAUDE_CODE_GIT_BASH_PATH/)

  // Invoke-TerminalRole must put Node.js on PATH so claude-agent-acp / codex-acp / gemini can spawn node.
  const terminalStart = taskSource.indexOf('function Invoke-TerminalRole')
  assert.ok(terminalStart >= 0)
  assert.match(taskSource.slice(terminalStart), /Find-NodeExecutable \$RootPath/)
})

test(
  'Windows: Resolve-ClaudeExecutable resolves npm claude.cmd to cli.js and rejects unresolvable .cmd shims',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-claude-shim-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'check.ps1')
    const agentsPath = join(REPO_ROOT, 'scripts/install/agents.ps1')
    writeFileSync(
      script,
      `param([string]$AgentsScript, [string]$TaskScript, [string]$Root)
$ErrorActionPreference = 'Stop'
$npmDir = Join-Path $Root 'npm'
$pkgDir = Join-Path $npmDir 'node_modules\\@anthropic-ai\\claude-code'
$brokenDir = Join-Path $Root 'broken'
$nativeDir = Join-Path $Root 'native'
New-Item -ItemType Directory -Force -Path $pkgDir, $brokenDir, $nativeDir | Out-Null
$cmdPath = Join-Path $npmDir 'claude.cmd'
$cliJs = Join-Path $pkgDir 'cli.js'
$brokenCmd = Join-Path $brokenDir 'claude.cmd'
$nativeExe = Join-Path $nativeDir 'claude.exe'
Set-Content -LiteralPath $cmdPath -Value '@echo off' -Encoding Ascii
Set-Content -LiteralPath $cliJs -Value '// fake cli' -Encoding Ascii
Set-Content -LiteralPath $brokenCmd -Value '@echo off' -Encoding Ascii
Set-Content -LiteralPath $nativeExe -Value 'exe' -Encoding Ascii
$env:USERPROFILE = Join-Path $Root 'empty-profile'
New-Item -ItemType Directory -Force -Path $env:USERPROFILE | Out-Null
foreach ($label in @('agents', 'task')) {
    $src = if ($label -eq 'agents') { $AgentsScript } else { $TaskScript }
    $ast = [Management.Automation.Language.Parser]::ParseFile($src, [ref]$null, [ref]$null)
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Resolve-ClaudeExecutable' }, $true)
    if (-not $fn) { throw "Missing Resolve-ClaudeExecutable in $label" }
    . ([scriptblock]::Create($fn.Extent.Text))
    $r1 = Resolve-ClaudeExecutable $cmdPath
    $r2 = Resolve-ClaudeExecutable $brokenCmd
    $r3 = Resolve-ClaudeExecutable $nativeExe
    [Console]::Out.WriteLine("$label npm=$r1 broken=$($null -eq $r2) native=$r3")
}
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, agentsPath, WINDOWS_TASK_PS1, dir],
      { encoding: 'utf8', timeout: 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /agents npm=.*\\@anthropic-ai\\claude-code\\cli\.js broken=True native=.*\\claude\.exe/)
    assert.match(res.stdout, /task npm=.*\\@anthropic-ai\\claude-code\\cli\.js broken=True native=.*\\claude\.exe/)
  },
)

test('install.ps1 registers interactive user tasks and windows-task.ps1 detects Session 0 / non-interactive principals for Computer Use', () => {
  const installSource = readFileSync(INSTALL_PS1, 'utf8')
  const taskSource = readFileSync(WINDOWS_TASK_PS1, 'utf8')

  // Scheduled Task registration must stay on Interactive user logon (never S4U / ServiceAccount / SYSTEM).
  assert.match(installSource, /New-ScheduledTaskPrincipal\s+-UserId\s+\$Account\s+-LogonType\s+Interactive\b/)
  assert.doesNotMatch(installSource, /-LogonType\s+(?:S4U|ServiceAccount|Password)\b/)

  // windows-task.ps1 must expose interactive desktop session & principal diagnostics and gate tray UI on them.
  assert.match(taskSource, /function Get-DesktopSessionContext\b/)
  assert.match(taskSource, /function Test-InteractiveTaskPrincipal\b/)
  assert.match(taskSource, /'Interactive',\s*'InteractiveOrPassword',\s*'3',\s*'6'/)
  assert.match(taskSource, /Session 0/)
  assert.match(taskSource, /LogonType Interactive/)
  assert.match(taskSource, /\$sessionCtx\.InteractiveDesktop/)
})

test(
  'Windows: Get-DesktopSessionContext and Test-InteractiveTaskPrincipal classify Session 0 vs interactive desktop sessions cleanly',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-desktop-session-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'check.ps1')
    writeFileSync(
      script,
      `param([string]$TaskScript)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($TaskScript, [ref]$null, [ref]$null)
foreach ($name in 'Get-DesktopSessionContext', 'Test-InteractiveTaskPrincipal') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing function $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}
$s0 = Get-DesktopSessionContext -SessionId 0 -UserInteractive $false -SessionName 'Services'
$s0Ui = Get-DesktopSessionContext -SessionId 0 -UserInteractive $true -SessionName ''
$s1 = Get-DesktopSessionContext -SessionId 1 -UserInteractive $true -SessionName 'Console'
$s1NoUi = Get-DesktopSessionContext -SessionId 1 -UserInteractive $false -SessionName ''
$pOk = Test-InteractiveTaskPrincipal -LogonType 'Interactive' -UserId 'WORKSTATION\\alice'
$pNum6 = Test-InteractiveTaskPrincipal -LogonType '6' -UserId 'WORKSTATION\\alice'
$pNum5 = Test-InteractiveTaskPrincipal -LogonType '5' -UserId 'WORKSTATION\\alice'
$pS4u = Test-InteractiveTaskPrincipal -LogonType 'S4U' -UserId 'WORKSTATION\\alice'
$pSys = Test-InteractiveTaskPrincipal -LogonType 'Interactive' -UserId 'NT AUTHORITY\\SYSTEM'
$pSvc = Test-InteractiveTaskPrincipal -LogonType 'ServiceAccount' -UserId 'LOCAL SERVICE'
[Console]::Out.WriteLine("s0=$($s0.InteractiveDesktop):$($s0.IsSession0):$($null -ne $s0.Warning)")
[Console]::Out.WriteLine("s0ui=$($s0Ui.InteractiveDesktop):$($s0Ui.IsSession0)")
[Console]::Out.WriteLine("s1=$($s1.InteractiveDesktop):$($s1.IsSession0):$($null -eq $s1.Warning)")
[Console]::Out.WriteLine("s1noui=$($s1NoUi.InteractiveDesktop):$($null -ne $s1NoUi.Warning)")
[Console]::Out.WriteLine("pok=$($pOk.Interactive):$($null -eq $pOk.Warning)")
[Console]::Out.WriteLine("pnum6=$($pNum6.Interactive):$($null -eq $pNum6.Warning)")
[Console]::Out.WriteLine("pnum5=$($pNum5.Interactive):$($null -ne $pNum5.Warning)")
[Console]::Out.WriteLine("ps4u=$($pS4u.Interactive):$($null -ne $pS4u.Warning)")
[Console]::Out.WriteLine("psys=$($pSys.Interactive):$($null -ne $pSys.Warning)")
[Console]::Out.WriteLine("psvc=$($pSvc.Interactive):$($null -ne $pSvc.Warning)")
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, WINDOWS_TASK_PS1],
      { encoding: 'utf8', timeout: 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /s0=False:True:True/)
    assert.match(res.stdout, /s0ui=False:True/)
    assert.match(res.stdout, /s1=True:False:True/)
    assert.match(res.stdout, /s1noui=False:True/)
    assert.match(res.stdout, /pok=True:True/)
    assert.match(res.stdout, /pnum6=True:True/)
    assert.match(res.stdout, /pnum5=False:True/)
    assert.match(res.stdout, /ps4u=False:True/)
    assert.match(res.stdout, /psys=False:True/)
    assert.match(res.stdout, /psvc=False:True/)
  },
)

test('windows-task.ps1 preserves PowerShell 5.1 exit codes, waits for bind IP, and supervises unexpected Open Terminal exits', () => {
  const taskSource = readFileSync(WINDOWS_TASK_PS1, 'utf8')
  const installSource = readFileSync(INSTALL_PS1, 'utf8')

  // PowerShell 5.1 drops $process.ExitCode unless $process.Handle is cached before exit.
  assert.match(taskSource, /\$null\s*=\s*\$process\.Handle/)
  assert.match(taskSource, /if\s*\(\$null\s*-eq\s*\$exitCode\)\s*\{\s*\$exitCode\s*=\s*1\s*\}/)

  // Wait for Tailscale/custom bind IP to appear at logon/wake and supervise crashes with bounded backoff.
  assert.match(taskSource, /function Test-LocalBindAddressReady\b/)
  assert.match(taskSource, /function Test-TerminalStopRequested\b/)
  assert.match(taskSource, /function Wait-ForBindAddress\b/)
  assert.match(taskSource, /function Get-TerminalRestartDelaySeconds\b/)
  assert.match(taskSource, /\$script:LastLoggedProcessStoppedByUser/)
  assert.match(taskSource, /terminal\.user-stopped/)
  assert.match(taskSource, /terminal\.supervisor\.pid/)

  const terminalStart = taskSource.indexOf('function Invoke-TerminalRole')
  assert.ok(terminalStart >= 0)
  const terminalBody = taskSource.slice(terminalStart)
  assert.match(terminalBody, /Wait-ForBindAddress\b/)
  assert.match(terminalBody, /Get-TerminalRestartDelaySeconds\b/)
  assert.match(terminalBody, /LastLoggedProcessStoppedByUser/)
  // Honors persistent user-stopped marker on automatic logon instead of clearing it.
  assert.match(terminalBody, /if\s*\(Test-Path\s+-LiteralPath\s+\$userStoppedPath\)\s*\{/)
  assert.doesNotMatch(terminalBody, /Remove-Item\s+-LiteralPath\s+\$userStoppedPath/)

  // install.ps1 clears user-stopped marker on explicit install/restart and stops old supervisor in Startup fallback mode.
  assert.match(installSource, /function Stop-TerminalSupervisor\b/)
  assert.match(installSource, /Stop-TerminalSupervisor\s+-PidPath\s+\$PidPath/)
  assert.match(installSource, /terminal\.user-stopped/)
})

test(
  'Windows: Test-LocalBindAddressReady and Get-TerminalRestartDelaySeconds behave predictably',
  { skip: process.platform !== 'win32' },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-bind-backoff-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'check.ps1')
    writeFileSync(
      script,
      `param([string]$TaskScript)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($TaskScript, [ref]$null, [ref]$null)
foreach ($name in 'Test-LocalBindAddressReady', 'Get-TerminalRestartDelaySeconds') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $fn) { throw "Missing function $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}
$rLoop = Test-LocalBindAddressReady '127.0.0.1'
$rAny = Test-LocalBindAddressReady '0.0.0.0'
$rMissing = Test-LocalBindAddressReady '100.64.250.251'
$delays = @(1, 2, 3, 4, 5, 9) | ForEach-Object { Get-TerminalRestartDelaySeconds -ConsecutiveFailures $_ }
[Console]::Out.WriteLine("loop=$rLoop any=$rAny missing=$rMissing delays=$($delays -join ',')")
`,
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
    )
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, WINDOWS_TASK_PS1],
      { encoding: 'utf8', timeout: 60_000, env },
    )
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
    assert.match(res.stdout, /loop=True any=True missing=False delays=2,5,10,20,30,30/)
  },
)
