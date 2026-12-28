// An Open Terminal the desktop app had started kept the port: the installer saw
// "something is listening", paired its own key, and the hub was refused.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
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

const run = (port: number, call: string, env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(
    'bash',
    ['-c', `source "$1"; TERMINAL_BIND=127.0.0.1 TERMINAL_PORT=${port} API_KEY=${KEY}; ${call}`, 'bash', INSTALL_SH],
    { encoding: 'utf8', timeout: 30_000, env },
  )

/** Runs `body` in Windows PowerShell with the named functions of install.ps1 loaded. */
function powershell(dir: string, functions: string[], body: string): string[] {
  const script = join(dir, 'check.ps1')
  writeFileSync(
    script,
    `param([string]$Installer)
$ErrorActionPreference = 'Stop'
$ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$null, [ref]$null)
foreach ($name in ${functions.map((name) => `'${name}'`).join(', ')}) {
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    . ([scriptblock]::Create($fn.Extent.Text))
}
${body}
`,
  )
  // PowerShell 7's module path breaks Windows PowerShell 5.1.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
  const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, INSTALL_PS1], {
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`)
  return res.stdout.trim().split(/\r?\n/)
}

test('install.sh asks Open Terminal directly, never through a proxy', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  const own = await listen(dir, 'open-terminal', KEY)
  const proxy = await listen(dir, 'proxy', 'nobody')
  t.after(() => {
    own.child.kill()
    proxy.child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const env = { ...process.env, http_proxy: `http://127.0.0.1:${proxy.port}`, no_proxy: '', NO_PROXY: '' }
  const res = run(own.port, 'free_terminal_port; verify_terminal_key 3', env)
  assert.equal(res.status, 0, res.stderr)
  assert.equal(own.child.signalCode, null)
})

test('install.sh accepts its own service coming back with the new key', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  // As under launchd KeepAlive, when the restart beats the next check: stopping it
  // leaves the port answering, now with the key from the rewritten env file.
  const script = join(dir, 'open-terminal.cjs')
  writeFileSync(
    script,
    `let key = 'the-old-key'
process.on('SIGTERM', () => { key = '${KEY}' })
require('node:http').createServer((q, r) => {
  r.statusCode = q.headers.authorization === 'Bearer ' + key ? 200 : 401
  r.end()
}).listen(0, '127.0.0.1', function () { console.log(this.address().port) })`,
  )
  const service = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => {
    service.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  const [line] = await once(service.stdout!, 'data')
  const res = run(Number(String(line).trim()), 'free_terminal_port; verify_terminal_key 3')
  assert.equal(res.status, 0, res.stderr)
})

test('install.sh only warns a hub install when its terminal is slow to answer', { skip: process.platform === 'win32' }, async () => {
  const gone = createServer().listen(0, '127.0.0.1')
  await once(gone, 'listening')
  const { port } = gone.address() as AddressInfo
  await new Promise((done) => gone.close(done))
  // The hub's summary (with the first-run setup token) must still be printed.
  const hub = run(port, 'MODE=hub; verify_terminal_key 1 || echo carried-on')
  assert.equal(hub.status, 0, hub.stderr)
  assert.match(hub.stdout, /carried-on/)
  assert.match(hub.stderr, /did not answer/)
  // A node must not pair a terminal nobody checked.
  assert.notEqual(run(port, 'MODE=node; verify_terminal_key 1 || echo carried-on').status, 0)
})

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

test('Windows: the key check reads a real server\'s answer', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  const server = await listen(dir, 'open-terminal', KEY)
  t.after(() => {
    server.child.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${server.port}`
  const statuses = powershell(dir, ['Get-TerminalKeyStatus'], `Get-TerminalKeyStatus '${url}' '${KEY}'
Get-TerminalKeyStatus '${url}' 'wrong'
Get-TerminalKeyStatus 'http://127.0.0.1:1' '${KEY}'`)
  assert.deepEqual(statuses, ['200', '401', '0'])
})

test('Windows: a port held by a program that refuses the key stops the install', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-key-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = powershell(dir, ['Test-TerminalKeyAccepted', 'Clear-TerminalPort', 'Assert-TerminalKey'], `function Write-Detail([string]$Text) { }
$script:status = 0
function Get-TerminalKeyStatus { $script:status }
function Stop-OrphanedService { }
foreach ($status in 0, 200, 401, 500) {
    $script:status = $status
    $cleared = 'ok'; try { Clear-TerminalPort -Url 'u' -Key 'k' -PidPath 'p' -Port 18080 } catch { $cleared = 'fail' }
    $verified = 'ok'; try { Assert-TerminalKey -Url 'u' -Key 'k' -TimeoutSeconds 0 } catch { $verified = 'fail' }
    Write-Output "$status $cleared $verified"
}
`)
  assert.deepEqual(out, ['0 ok fail', '200 ok ok', '401 fail fail', '500 fail fail'])
})
