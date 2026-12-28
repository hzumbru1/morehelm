// An Open Terminal the desktop app had started kept the port: the installer saw
// "something is listening", paired its own key, and the hub was refused.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_SH = join(REPO_ROOT, 'scripts/install/install.sh')
const INSTALL_PS1 = join(REPO_ROOT, 'scripts/install/install.ps1')
const KEY = 'test-key-for-the-installer'

/** A server in its own process whose command line holds `name`. */
async function listen(dir: string, name: string, key: string) {
  const script = join(dir, `${name}.cjs`)
  writeFileSync(
    script,
    `require('node:http').createServer((q, r) => {
  r.statusCode = q.headers.authorization === 'Bearer ${key}' ? 200 : 401
  r.end()
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })`,
  )
  const child: ChildProcess = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(child.stdout!, 'data')
  return { child, port: Number(String(line).trim()) }
}

const run = (port: number, call: string) =>
  spawnSync(
    'bash',
    ['-c', `source "$1"; TERMINAL_BIND=127.0.0.1 TERMINAL_PORT=${port} API_KEY=${KEY}; ${call}`, 'bash', INSTALL_SH],
    { encoding: 'utf8', timeout: 30_000 },
  )

test('install.sh frees the port only from an Open Terminal that refuses its key', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  const children: ChildProcess[] = []
  t.after(() => {
    children.forEach((child) => child.kill())
    rmSync(dir, { recursive: true, force: true })
  })
  const start = async (name: string, key: string) => {
    const server = await listen(dir, name, key)
    children.push(server.child)
    return server
  }

  const stale = await start('open-terminal', 'the-app-key')
  const exited = once(stale.child, 'exit')
  const freed = run(stale.port, 'free_terminal_port')
  assert.equal(freed.status, 0, freed.stderr)
  await exited

  const other = await start('something-else', 'another-key')
  const refused = run(other.port, 'free_terminal_port')
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, new RegExp(`Port ${other.port} is used by another program`))
  assert.equal(other.child.exitCode, null)
  assert.notEqual(run(other.port, 'verify_terminal_key 3').status, 0)

  const own = await start('open-terminal', KEY)
  assert.equal(run(own.port, 'free_terminal_port; verify_terminal_key 3').status, 0)
  assert.equal(own.child.exitCode, null)
})

test('both installers check the key before they pair', () => {
  const sh = readFileSync(INSTALL_SH, 'utf8')
  assert.match(sh, /\n +free_terminal_port\n[\s\S]*launchd_install "\$TERMINAL_LABEL"/)
  assert.match(sh, /\n {2}probe_services\n {2}register_with_hub\n/)
  assert.match(sh, /probe_services\(\) \{[\s\S]*?verify_terminal_key "\$terminal_wait_secs"/)
  const ps1 = readFileSync(INSTALL_PS1, 'utf8')
  assert.match(ps1, /Clear-TerminalPort -Url \$terminalUrl[\s\S]*Restart-MoreHelmTask -TaskName \$TerminalTaskName[\s\S]*Assert-TerminalKey -Url \$terminalUrl[\s\S]*\/api\/pair\/claim/)
})

test('Windows: a port held by a program that refuses the key stops the install', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'check.ps1')
  writeFileSync(
    script,
    `param([string]$Installer)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
foreach ($name in 'Test-TerminalKeyAccepted', 'Clear-TerminalPort', 'Assert-TerminalKey') {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Write-Detail([string]$Text) { }
$script:status = 0
function Get-TerminalKeyStatus { $script:status }
function Stop-OrphanedService { }
foreach ($status in 0, 200, 401, 500) {
    $script:status = $status
    $cleared = 'ok'; try { Clear-TerminalPort -Url 'u' -Key 'k' -PidPath 'p' -Port 18080 } catch { $cleared = 'fail' }
    $verified = 'ok'; try { Assert-TerminalKey -Url 'u' -Key 'k' -TimeoutSeconds 0 } catch { $verified = 'fail' }
    Write-Output "$status $cleared $verified"
}
`,
  )
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  assert.deepEqual(res.stdout.trim().split(/\r?\n/), ['0 ok fail', '200 ok ok', '401 fail fail', '500 fail fail'])
})
