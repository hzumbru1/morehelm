import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_SH = join(REPO_ROOT, 'scripts/install/install.sh')
const INSTALL_PS1 = join(REPO_ROOT, 'scripts/install/install.ps1')

function run(command: string, args: string[], options: Parameters<typeof spawnSync>[2] = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 30_000,
    ...options,
  })
}

function combinedOutput(res: ReturnType<typeof spawnSync>): string {
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`
}

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'overseeker-sandbox-install-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('install.sh passes bash syntax check', () => {
  const res = run('bash', ['-n', INSTALL_SH])
  assert.equal(res.status, 0, combinedOutput(res))
})

test('install.sh --help advertises all sandbox flags and modes', () => {
  const res = run('bash', [INSTALL_SH, '--help'], {
    env: { ...process.env, NO_COLOR: '1' },
  })
  assert.equal(res.status, 0, combinedOutput(res))
  const out = combinedOutput(res)
  assert.match(out, /--sandbox\b/)
  assert.match(out, /--sandbox-backend\b/)
  assert.match(out, /--sandbox-network\b/)
  assert.match(out, /--sandbox-root\b/)
  assert.match(out, /read-only/)
  assert.match(out, /workspace/)
  assert.match(out, /container/)
  assert.match(out, /os-native/)
  assert.match(out, /OVERSEEKER_SANDBOX_ROOT/)
})

test('install.sh rejects unknown --sandbox, --sandbox-backend, and --sandbox-network values', () => {
  const badCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['--mode', 'node', '--sandbox', 'bogus', '--dry-run'], pattern: /invalid --sandbox/i },
    {
      args: ['--mode', 'node', '--sandbox-backend', 'kvm', '--dry-run'],
      pattern: /invalid --sandbox-backend/i,
    },
    {
      args: ['--mode', 'node', '--sandbox-network', 'unrestricted', '--dry-run'],
      pattern: /invalid --sandbox-network/i,
    },
  ]

  for (const { args, pattern } of badCases) {
    const res = run('bash', [INSTALL_SH, ...args], {
      env: { ...process.env, NO_COLOR: '1' },
    })
    assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`)
    assert.match(combinedOutput(res), pattern)
  }
})

test('install.sh rejects missing or unsafe --sandbox-root when sandboxed', (t) => {
  const root = makeTempDir(t)
  const fakeHome = join(root, 'custom-home')
  mkdirSync(fakeHome, { recursive: true })
  const escapeLink = join(root, 'escape-root-link')
  symlinkSync('/', escapeLink)

  const badRoots: Array<{ label: string; args: string[] }> = [
    { label: 'missing --sandbox-root', args: ['--mode', 'node', '--sandbox', 'workspace', '--dry-run'] },
    {
      label: 'missing --sandbox-root in read-only',
      args: ['--mode', 'node', '--sandbox', 'read-only', '--dry-run'],
    },
    {
      label: 'relative path',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', './project', '--dry-run'],
    },
    {
      label: 'tilde path',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '~/project', '--dry-run'],
    },
    {
      label: 'filesystem root /',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/', '--dry-run'],
    },
    {
      label: 'bare macOS home /Users/demo',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/Users/demo', '--dry-run'],
    },
    {
      label: 'lowercase macOS home /users/demo (APFS case-insensitive bypass)',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/users/demo', '--dry-run'],
    },
    {
      label: 'uppercase macOS home /USERS/DEMO/',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/USERS/DEMO/', '--dry-run'],
    },
    {
      label: 'bare Linux home /home/demo',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/home/demo', '--dry-run'],
    },
    {
      label: 'uppercase Linux home /HOME/demo',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/HOME/demo', '--dry-run'],
    },
    {
      label: 'bare /root',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/root', '--dry-run'],
    },
    {
      label: 'uppercase /ROOT',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', '/ROOT', '--dry-run'],
    },
    {
      label: 'custom $HOME',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', fakeHome, '--dry-run'],
    },
    {
      label: 'uppercase custom $HOME (APFS case-insensitive check)',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', fakeHome.toUpperCase(), '--dry-run'],
    },
    {
      label: 'parent traversal ..',
      args: [
        '--mode',
        'node',
        '--sandbox',
        'workspace',
        '--sandbox-root',
        '/Users/demo/work/../secret',
        '--dry-run',
      ],
    },
    {
      label: 'newline control char injection',
      args: [
        '--mode',
        'node',
        '--sandbox',
        'workspace',
        '--sandbox-root',
        '/Users/demo/work\n(allow default)',
        '--dry-run',
      ],
    },
    {
      label: 'symlink escape to /',
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-root', escapeLink, '--dry-run'],
    },
  ]

  for (const { label, args } of badRoots) {
    const res = run('bash', [INSTALL_SH, ...args], {
      env: { ...process.env, HOME: fakeHome, NO_COLOR: '1' },
    })
    assert.notEqual(res.status, 0, `expected failure for ${label}: ${combinedOutput(res)}`)
  }
})

test('install.sh fails closed when container backend is requested without docker/podman', (t) => {
  const root = makeTempDir(t)
  const fakeBin = join(root, 'bin')
  const wsDir = join(root, 'workspace')
  const prefix = join(root, 'prefix')
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  // Provide minimal standard tools (curl, tar, uname, tr, wc, id, mktemp) without docker/podman.
  for (const tool of ['curl', 'tar', 'uname', 'tr', 'wc', 'id', 'mktemp', 'dirname', 'basename', 'rm', 'sed', 'awk', 'grep', 'cut', 'hostname']) {
    const found = run('sh', ['-c', `command -v ${tool}`]).stdout?.trim()
    if (found) {
      symlinkSync(found, join(fakeBin, tool))
    }
  }

  const res = run(
    '/bin/bash',
    [
      INSTALL_SH,
      '--mode',
      'node',
      '--prefix',
      prefix,
      '--terminal-bind',
      '127.0.0.1',
      '--sandbox',
      'workspace',
      '--sandbox-backend',
      'container',
      '--sandbox-root',
      wsDir,
      '--dry-run',
    ],
    {
      env: {
        HOME: join(root, 'home'),
        PATH: fakeBin,
        NO_COLOR: '1',
      },
    },
  )

  assert.notEqual(res.status, 0, `expected fail-closed exit when docker/podman absent:\n${combinedOutput(res)}`)
  assert.match(combinedOutput(res), /neither docker nor podman was found/i)
})

test('install.sh succeeds in dry-run with --sandbox none and with stubbed docker container backend', (t) => {
  const root = makeTempDir(t)
  const fakeBin = join(root, 'bin')
  const fakeHome = join(root, 'home')
  const wsDir = join(root, 'workspace')
  const prefix = join(root, 'prefix')
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  const noneRes = run(
    'bash',
    [
      INSTALL_SH,
      '--mode',
      'node',
      '--prefix',
      prefix,
      '--terminal-bind',
      '127.0.0.1',
      '--sandbox',
      'none',
      '--no-services',
      '--dry-run',
    ],
    {
      env: { ...process.env, HOME: fakeHome, NO_COLOR: '1' },
    },
  )
  assert.equal(noneRes.status, 0, combinedOutput(noneRes))
  assert.match(combinedOutput(noneRes), /sandbox\s+none/)

  // Stub docker on PATH -> container backend resolves cleanly.
  const dockerStub = join(fakeBin, 'docker')
  writeFileSync(dockerStub, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  chmodSync(dockerStub, 0o755)

  const containerRes = run(
    'bash',
    [
      INSTALL_SH,
      '--mode',
      'node',
      '--prefix',
      prefix,
      '--terminal-bind',
      '127.0.0.1',
      '--sandbox',
      'read-only',
      '--sandbox-backend',
      'container',
      '--sandbox-network',
      'none',
      '--sandbox-root',
      wsDir,
      '--no-services',
      '--dry-run',
    ],
    {
      env: { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, NO_COLOR: '1' },
    },
  )
  assert.equal(containerRes.status, 0, combinedOutput(containerRes))
  const out = combinedOutput(containerRes)
  assert.match(out, /sandbox: mode=read-only backend=container/)
  assert.match(out, /sandbox\s+read-only/)
})

test('install.sh generated launcher runs hardened docker argv and fails closed when backend is missing', (t) => {
  const root = makeTempDir(t)
  const prefix = join(root, 'prefix')
  const binDir = join(prefix, 'bin')
  const etcDir = join(prefix, 'etc')
  const wsDir = join(root, 'workspace')
  const fakeBin = join(root, 'fake-bin')
  const argLog = join(root, 'docker-args.log')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(etcDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })

  // Generate the real overseeker-terminal launcher by sourcing install.sh.
  const genDriver = [
    'source "$INSTALL_SH"',
    'MODE="node"',
    'DRY_RUN=0',
    'PREFIX="$TEST_PREFIX"',
    'BIN_DIR="$TEST_PREFIX/bin"',
    'ETC_DIR="$TEST_PREFIX/etc"',
    'OT_ENV_FILE="$TEST_PREFIX/etc/open-terminal.env"',
    'TERMINAL_LAUNCHER="$TEST_PREFIX/bin/overseeker-terminal"',
    'write_launchers',
  ].join('\n')
  const genRes = run('/bin/bash', ['-c', genDriver], {
    env: { ...process.env, INSTALL_SH, TEST_PREFIX: prefix, NO_COLOR: '1' },
  })
  assert.equal(genRes.status, 0, combinedOutput(genRes))

  const launcher = join(binDir, 'overseeker-terminal')
  const syntaxRes = run('/bin/bash', ['-n', launcher])
  assert.equal(syntaxRes.status, 0, combinedOutput(syntaxRes))

  // Write stub open-terminal that would fail the test if ever executed unsandboxed.
  const otStub = join(binDir, 'open-terminal')
  writeFileSync(otStub, '#!/bin/sh\necho UNEXPECTED_BARE_LAUNCH >&2\nexit 99\n', { mode: 0o755 })
  chmodSync(otStub, 0o755)

  // Write stub docker that logs argv and exits 0.
  const dockerStub = join(fakeBin, 'docker')
  writeFileSync(
    dockerStub,
    '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a" >> "$TEST_ARG_LOG"; done\nexit 0\n',
    { mode: 0o755 },
  )
  chmodSync(dockerStub, 0o755)

  const envFile = join(etcDir, 'open-terminal.env')
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "OVERSEEKER_SANDBOX_MODE='read-only'",
      "OVERSEEKER_SANDBOX_BACKEND='container'",
      "OVERSEEKER_SANDBOX_NETWORK='none'",
      `OVERSEEKER_SANDBOX_ROOT='${wsDir}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )

  const launchOk = run('/bin/bash', [launcher], {
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      TEST_ARG_LOG: argLog,
    },
  })
  assert.equal(launchOk.status, 0, combinedOutput(launchOk))
  const loggedArgs = readFileSync(argLog, 'utf8').trim().split('\n')
  assert.ok(loggedArgs.includes('run'))
  assert.ok(loggedArgs.includes('--rm'))
  assert.ok(loggedArgs.includes('--cap-drop=ALL'))
  assert.ok(loggedArgs.includes('--security-opt=no-new-privileges'))
  assert.ok(loggedArgs.includes('--read-only'))
  assert.ok(loggedArgs.includes('/tmp:rw,noexec,nosuid,size=512m'))
  assert.ok(loggedArgs.includes('256'))
  assert.ok(loggedArgs.includes('2g'))
  assert.ok(loggedArgs.includes('--network=none'))
  assert.ok(loggedArgs.includes('OPEN_TERMINAL_API_KEY'))
  assert.ok(loggedArgs.some((a) => a.endsWith(':/workspace:ro')))
  assert.ok(
    !loggedArgs.some((a) => a.includes('super-secret-installer-token')),
    'API key value must never appear in docker CLI argv',
  )

  // Now run with a PATH lacking docker/podman -> must FAIL CLOSED (never invoke bare open-terminal!).
  const bareBin = join(root, 'bare-bin')
  mkdirSync(bareBin, { recursive: true })
  for (const tool of ['tr', 'wc', 'uname']) {
    const found = run('/bin/sh', ['-c', `command -v ${tool}`]).stdout?.trim()
    if (found) symlinkSync(found, join(bareBin, tool))
  }
  const launchFail = run('/bin/bash', [launcher], {
    env: { HOME: join(root, 'home'), PATH: bareBin },
  })
  assert.notEqual(launchFail.status, 0)
  assert.notEqual(launchFail.status, 99, 'must never silently downgrade to bare open-terminal')
  assert.match(combinedOutput(launchFail), /Refusing to start unsandboxed/i)

  // Generated launcher must reject lowercase /users/demo (macOS APFS case-insensitive bypass).
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "OVERSEEKER_SANDBOX_MODE='workspace'",
      "OVERSEEKER_SANDBOX_BACKEND='container'",
      "OVERSEEKER_SANDBOX_NETWORK='none'",
      "OVERSEEKER_SANDBOX_ROOT='/users/demo'",
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const lowerHomeFail = run('/bin/bash', [launcher], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  })
  assert.notEqual(lowerHomeFail.status, 0)
  assert.match(combinedOutput(lowerHomeFail), /refusing to mount bare home directory/i)

  // Generated launcher must reject control chars/newlines in TMPDIR and HOME before SBPL generation.
  if (process.platform === 'darwin') {
    writeFileSync(
      envFile,
      [
        "OPEN_TERMINAL_HOST='127.0.0.1'",
        "OPEN_TERMINAL_PORT='18080'",
        "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
        "OVERSEEKER_SANDBOX_MODE='workspace'",
        "OVERSEEKER_SANDBOX_BACKEND='os-native'",
        "OVERSEEKER_SANDBOX_NETWORK='none'",
        `OVERSEEKER_SANDBOX_ROOT='${wsDir}'`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    const badTmpRes = run('/bin/bash', [launcher], {
      env: { ...process.env, TMPDIR: '/tmp/bad\n(allow default)' },
    })
    assert.notEqual(badTmpRes.status, 0)
    assert.match(combinedOutput(badTmpRes), /TMPDIR contains control characters/i)

    const badHomeRes = run('/bin/bash', [launcher], {
      env: { ...process.env, HOME: '/Users/demo\n(allow default)' },
    })
    assert.notEqual(badHomeRes.status, 0)
    assert.match(combinedOutput(badHomeRes), /HOME contains control characters/i)
  }
})

test('install.ps1 is ASCII-only (after optional UTF-8 BOM) and enforces sandbox parameters and fail-closed guards', (t) => {
  const rawBytes = readFileSync(INSTALL_PS1)
  const hasBom =
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf
  const bodyBytes = hasBom ? rawBytes.subarray(3) : rawBytes
  const nonAscii = [...bodyBytes].filter((b) => b > 0x7f)
  assert.deepEqual(nonAscii, [], 'install.ps1 body must remain ASCII-only for Windows PowerShell 5.1')

  const ps1 = bodyBytes.toString('ascii')
  assert.match(ps1, /\.PARAMETER Sandbox\b/)
  assert.match(ps1, /\.PARAMETER SandboxBackend\b/)
  assert.match(ps1, /\.PARAMETER SandboxNetwork\b/)
  assert.match(ps1, /\.PARAMETER SandboxRoot\b/)

  assert.match(ps1, /\[ValidateSet\('none',\s*'read-only',\s*'workspace'\)\]\s*\[string\]\$Sandbox\s*=\s*'none'/)
  assert.match(
    ps1,
    /\[ValidateSet\('auto',\s*'container',\s*'os-native'\)\]\s*\[string\]\$SandboxBackend\s*=\s*'auto'/,
  )
  assert.match(
    ps1,
    /\[ValidateSet\('none',\s*'allowlist',\s*'full'\)\]\s*\[string\]\$SandboxNetwork\s*=\s*'none'/,
  )
  assert.match(ps1, /\[string\]\$SandboxRoot\s*=\s*''/)

  // Fail-closed Windows guards: os-native rejected, missing Docker/Podman rejected, root/home/traversal rejected.
  assert.match(ps1, /OS-native sandbox is not supported on Windows/i)
  assert.match(ps1, /requires Docker Desktop \(WSL2\) or Podman on Windows/i)
  assert.match(ps1, /function Assert-ValidSandboxRoot/)
  assert.match(ps1, /function ConvertFrom-NtLinkTarget/)
  assert.match(ps1, /StartsWith\('\\\?\?\\'\)/)
  assert.match(ps1, /StartsWith\('\\\\\?\\'\)/)
  assert.match(ps1, /Assert-RuntimeSandboxPathSafe/)
  assert.match(ps1, /\(\$rawSegs -contains ''\.\.''\) -or \(\$rawSegs -contains ''\.''\)/)
  assert.match(ps1, /foreach \(\$homeVar in @\(\$env:USERPROFILE, \$env:HOME\)\)/)
  assert.match(ps1, /\$sbItem\.Attributes -band \[IO\.FileAttributes\]::ReparsePoint/)
  assert.match(ps1, /Refusing to mount filesystem root/i)
  assert.match(ps1, /Refusing to mount bare home directory/i)
  assert.match(ps1, /--cap-drop=ALL/)
  assert.match(ps1, /--security-opt=no-new-privileges/)
  assert.match(ps1, /--read-only/)
  assert.match(ps1, /\/tmp:rw,noexec,nosuid,size=512m/)
  assert.match(ps1, /--pids-limit/)
  assert.match(ps1, /--memory/)
  assert.match(ps1, /--network=none/)
  assert.match(ps1, /''-e'',\s*''OPEN_TERMINAL_API_KEY''/)
  assert.doesNotMatch(ps1, /OPEN_TERMINAL_API_KEY=\$apiKey/)

  // If pwsh is installed on this host, validate PowerShell AST syntax as well.
  const parserProgram = [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:OVERSEEKER_INSTALL_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')
  const parseRes = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', parserProgram], {
    env: { ...process.env, OVERSEEKER_INSTALL_PS1: INSTALL_PS1 },
  })
  if (parseRes.error && (parseRes.error as NodeJS.ErrnoException).code === 'ENOENT') {
    // pwsh is optional on macOS/Linux hosts without PowerShell 7 installed.
    return
  }
  assert.equal(parseRes.status, 0, combinedOutput(parseRes))
})
