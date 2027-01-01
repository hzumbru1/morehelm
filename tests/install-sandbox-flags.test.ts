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
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-sandbox-install-test-'))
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
  assert.match(out, /MOREHELM_SANDBOX_ROOT/)
})

test('install.sh rejects unknown --sandbox, --sandbox-backend, --sandbox-network values and unimplemented allowlist', () => {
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
    {
      args: ['--mode', 'node', '--sandbox', 'workspace', '--sandbox-network', 'allowlist', '--sandbox-root', '/tmp', '--dry-run'],
      pattern: /Network allowlist mode is not yet enforced/i,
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

test('install.sh resolves backends with live daemon probe, rejects container+none, and prefers Seatbelt on macOS for network=none', (t) => {
  const root = makeTempDir(t)
  const fakeBin = join(root, 'bin')
  const stoppedBin = join(root, 'stopped-bin')
  const fakeHome = join(root, 'home')
  const wsDir = join(root, 'workspace')
  const prefix = join(root, 'prefix')
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(stoppedBin, { recursive: true })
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

  // Healthy docker stub (`docker info` exits 0) + stopped podman stub so Linux
  // CI runners with pre-installed rootless podman never touch temp HOME.
  const dockerStub = join(fakeBin, 'docker')
  writeFileSync(dockerStub, '#!/bin/sh\n[ "$1" = "info" ] && exit 0\nexit 0\n', { mode: 0o755 })
  chmodSync(dockerStub, 0o755)
  const podmanStub = join(fakeBin, 'podman')
  writeFileSync(podmanStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  chmodSync(podmanStub, 0o755)

  // Container + network=none MUST fail closed before spawning.
  const containerNoneFail = run(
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
  assert.notEqual(containerNoneFail.status, 0, combinedOutput(containerNoneFail))
  assert.match(combinedOutput(containerNoneFail), /Container sandbox does not support network 'none'/i)

  // Container + network=full succeeds with healthy docker daemon.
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
      'full',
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

  // Stopped docker + podman stubs (`info` exits 1) so hosts with pre-installed
  // /usr/bin/podman (such as GitHub Actions ubuntu-latest) also test the
  // stopped-daemon fail-closed path deterministically.
  for (const rt of ['docker', 'podman']) {
    const stub = join(stoppedBin, rt)
    writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    chmodSync(stub, 0o755)
  }

  const stoppedExplicit = run(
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
      'workspace',
      '--sandbox-backend',
      'container',
      '--sandbox-network',
      'full',
      '--sandbox-root',
      wsDir,
      '--no-services',
      '--dry-run',
    ],
    {
      env: { ...process.env, HOME: fakeHome, PATH: `${stoppedBin}:/usr/bin:/bin`, NO_COLOR: '1' },
    },
  )
  assert.notEqual(stoppedExplicit.status, 0, combinedOutput(stoppedExplicit))
  assert.match(combinedOutput(stoppedExplicit), /daemon is not running/i)

  if (process.platform === 'darwin') {
    // On macOS, Auto + network=none MUST prefer Seatbelt even when Docker is healthy!
    const macAutoNone = run(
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
        'workspace',
        '--sandbox-backend',
        'auto',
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
    assert.equal(macAutoNone.status, 0, combinedOutput(macAutoNone))
    assert.match(combinedOutput(macAutoNone), /sandbox: mode=workspace backend=seatbelt/)

    // On macOS, Auto + network=full falls back to Seatbelt when Docker daemon is stopped!
    const macAutoStopped = run(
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
        'workspace',
        '--sandbox-backend',
        'auto',
        '--sandbox-network',
        'full',
        '--sandbox-root',
        wsDir,
        '--no-services',
        '--dry-run',
      ],
      {
        env: { ...process.env, HOME: fakeHome, PATH: `${stoppedBin}:/usr/bin:/bin`, NO_COLOR: '1' },
      },
    )
    assert.equal(macAutoStopped.status, 0, combinedOutput(macAutoStopped))
    assert.match(combinedOutput(macAutoStopped), /sandbox: mode=workspace backend=seatbelt/)
  }
})

test('install.sh generated launcher runs hardened container argv, enforces fail-closed guards, and writes atomic Seatbelt profile', (t) => {
  const root = makeTempDir(t)
  const prefix = join(root, 'prefix')
  const binDir = join(prefix, 'bin')
  const etcDir = join(prefix, 'etc')
  const wsDir = join(root, 'workspace')
  const fakeBin = join(root, 'fake-bin')
  const argLog = join(root, 'docker-args.log')
  const rmLog = join(root, 'docker-rm.log')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(etcDir, { recursive: true })
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })

  // Generate the real morehelm-terminal launcher by sourcing install.sh.
  const genDriver = [
    'source "$INSTALL_SH"',
    'MODE="node"',
    'DRY_RUN=0',
    'PREFIX="$TEST_PREFIX"',
    'BIN_DIR="$TEST_PREFIX/bin"',
    'ETC_DIR="$TEST_PREFIX/etc"',
    'OT_ENV_FILE="$TEST_PREFIX/etc/open-terminal.env"',
    'TERMINAL_LAUNCHER="$TEST_PREFIX/bin/morehelm-terminal"',
    'write_launchers',
  ].join('\n')
  const genRes = run('/bin/bash', ['-c', genDriver], {
    env: { ...process.env, INSTALL_SH, TEST_PREFIX: prefix, NO_COLOR: '1' },
  })
  assert.equal(genRes.status, 0, combinedOutput(genRes))

  const launcher = join(binDir, 'morehelm-terminal')
  const syntaxRes = run('/bin/bash', ['-n', launcher])
  assert.equal(syntaxRes.status, 0, combinedOutput(syntaxRes))

  // Write stub open-terminal that would fail the test if ever executed unsandboxed.
  const otStub = join(binDir, 'open-terminal')
  writeFileSync(otStub, '#!/bin/sh\necho UNEXPECTED_BARE_LAUNCH >&2\nexit 99\n', { mode: 0o755 })
  chmodSync(otStub, 0o755)

  // Write stub docker that answers `info`, logs `rm`, and logs `run` argv.
  const dockerStub = join(fakeBin, 'docker')
  writeFileSync(
    dockerStub,
    [
      '#!/bin/sh',
      'if [ "$1" = "info" ]; then exit 0; fi',
      'if [ "$1" = "rm" ]; then printf "%s\\n" "$*" >> "$TEST_RM_LOG"; exit 0; fi',
      'for a in "$@"; do printf "%s\\n" "$a" >> "$TEST_ARG_LOG"; done',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  chmodSync(dockerStub, 0o755)

  const envFile = join(etcDir, 'open-terminal.env')
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='::1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "MOREHELM_SANDBOX_MODE='read-only'",
      "MOREHELM_SANDBOX_BACKEND='container'",
      "MOREHELM_SANDBOX_NETWORK='full'",
      `MOREHELM_SANDBOX_ROOT='${wsDir}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )

  const launchOk = run('/bin/bash', [launcher], {
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      TEST_ARG_LOG: argLog,
      TEST_RM_LOG: rmLog,
    },
  })
  assert.equal(launchOk.status, 0, combinedOutput(launchOk))
  const rmLines = readFileSync(rmLog, 'utf8').trim()
  assert.match(rmLines, /rm -f morehelm-open-terminal/)

  const loggedArgs = readFileSync(argLog, 'utf8').trim().split('\n')
  assert.ok(loggedArgs.includes('run'))
  assert.ok(loggedArgs.includes('--rm'))
  assert.ok(loggedArgs.includes('--name'))
  assert.ok(loggedArgs.includes('morehelm-open-terminal'))
  assert.ok(loggedArgs.includes('--entrypoint'))
  assert.ok(loggedArgs.includes('open-terminal'))
  assert.ok(loggedArgs.includes('--cap-drop=ALL'))
  assert.ok(loggedArgs.includes('--security-opt=no-new-privileges'))
  assert.ok(loggedArgs.includes('--read-only'))
  assert.ok(loggedArgs.includes('/tmp:rw,noexec,nosuid,size=512m'))
  assert.ok(loggedArgs.includes('/home/user:rw,nosuid,size=256m'))
  assert.ok(loggedArgs.includes('HOME=/tmp'))
  assert.ok(loggedArgs.includes('XDG_DATA_HOME=/tmp/.local/share'))
  assert.ok(loggedArgs.includes('XDG_STATE_HOME=/tmp/.local/state'))
  assert.ok(loggedArgs.includes('XDG_CACHE_HOME=/tmp/.cache'))
  assert.ok(loggedArgs.includes('256'))
  assert.ok(loggedArgs.includes('2g'))
  assert.ok(!loggedArgs.includes('--network=none'), 'container must never emit --network=none')
  assert.ok(loggedArgs.includes('[::1]:18080:18080'), 'IPv6 bind host must be bracketed for docker -p')
  assert.ok(loggedArgs.includes('OPEN_TERMINAL_API_KEY'))
  assert.ok(loggedArgs.some((a) => a.endsWith(':/workspace:ro')))
  // Verify tail argv passes `run --host 0.0.0.0 --port 18080` directly (NO duplicate `open-terminal`).
  const tail = loggedArgs.slice(-5)
  assert.deepEqual(tail, ['run', '--host', '0.0.0.0', '--port', '18080'])
  assert.ok(
    !loggedArgs.some((a) => a.includes('super-secret-installer-token')),
    'API key value must never appear in docker CLI argv',
  )

  // Container + network='none' must FAIL CLOSED before spawning docker.
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "MOREHELM_SANDBOX_MODE='read-only'",
      "MOREHELM_SANDBOX_BACKEND='container'",
      "MOREHELM_SANDBOX_NETWORK='none'",
      `MOREHELM_SANDBOX_ROOT='${wsDir}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const containerNoneFail = run('/bin/bash', [launcher], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, TEST_ARG_LOG: argLog, TEST_RM_LOG: rmLog },
  })
  assert.notEqual(containerNoneFail.status, 0)
  assert.notEqual(containerNoneFail.status, 99)
  assert.match(combinedOutput(containerNoneFail), /Container sandbox does not support network 'none'/i)

  // Network='allowlist' must FAIL CLOSED.
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "MOREHELM_SANDBOX_MODE='workspace'",
      "MOREHELM_SANDBOX_BACKEND='auto'",
      "MOREHELM_SANDBOX_NETWORK='allowlist'",
      `MOREHELM_SANDBOX_ROOT='${wsDir}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const allowlistFail = run('/bin/bash', [launcher], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  })
  assert.notEqual(allowlistFail.status, 0)
  assert.match(combinedOutput(allowlistFail), /Network allowlist mode is not yet enforced/i)

  // Nonexistent MOREHELM_SANDBOX_ROOT must FAIL CLOSED.
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "MOREHELM_SANDBOX_MODE='workspace'",
      "MOREHELM_SANDBOX_BACKEND='container'",
      "MOREHELM_SANDBOX_NETWORK='full'",
      `MOREHELM_SANDBOX_ROOT='${join(root, 'does-not-exist')}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const missingRootFail = run('/bin/bash', [launcher], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  })
  assert.notEqual(missingRootFail.status, 0)
  assert.match(combinedOutput(missingRootFail), /does not exist/i)

  // Now run with a PATH lacking docker/podman -> must FAIL CLOSED (never invoke bare open-terminal!).
  writeFileSync(
    envFile,
    [
      "OPEN_TERMINAL_HOST='127.0.0.1'",
      "OPEN_TERMINAL_PORT='18080'",
      "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
      "MOREHELM_SANDBOX_MODE='read-only'",
      "MOREHELM_SANDBOX_BACKEND='container'",
      "MOREHELM_SANDBOX_NETWORK='full'",
      `MOREHELM_SANDBOX_ROOT='${wsDir}'`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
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
      "MOREHELM_SANDBOX_MODE='workspace'",
      "MOREHELM_SANDBOX_BACKEND='container'",
      "MOREHELM_SANDBOX_NETWORK='full'",
      "MOREHELM_SANDBOX_ROOT='/users/demo'",
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const lowerHomeFail = run('/bin/bash', [launcher], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  })
  assert.notEqual(lowerHomeFail.status, 0)
  assert.match(combinedOutput(lowerHomeFail), /refusing to mount bare home directory/i)

  // Generated launcher on macOS: reject control chars in TMPDIR/HOME and generate atomic Seatbelt profile.
  if (process.platform === 'darwin') {
    writeFileSync(
      envFile,
      [
        "OPEN_TERMINAL_HOST='127.0.0.1'",
        "OPEN_TERMINAL_PORT='18080'",
        "OPEN_TERMINAL_API_KEY='super-secret-installer-token-0123456789'",
        "MOREHELM_SANDBOX_MODE='workspace'",
        "MOREHELM_SANDBOX_BACKEND='os-native'",
        "MOREHELM_SANDBOX_NETWORK='none'",
        `MOREHELM_SANDBOX_ROOT='${wsDir}'`,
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

    // Replace stub open-terminal with a quick checker that prints XDG env vars and exits 0.
    const sbTmp = join(root, 'sb-tmp')
    mkdirSync(sbTmp, { recursive: true })
    writeFileSync(
      otStub,
      '#!/bin/sh\nprintf "XDG=%s|%s|%s\\n" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"\nexit 0\n',
      { mode: 0o755 },
    )
    chmodSync(otStub, 0o755)
    const sbRun = run('/bin/bash', [launcher], {
      env: { ...process.env, TMPDIR: sbTmp },
    })
    assert.equal(sbRun.status, 0, combinedOutput(sbRun))
    assert.match(
      combinedOutput(sbRun),
      /XDG=.*morehelm-sandbox-xdg\/data\|.*morehelm-sandbox-xdg\/state\|.*morehelm-sandbox-xdg\/cache/,
    )
    const sbProfilePath = join(prefix, 'run', 'seatbelt.sb')
    const sbProfile = readFileSync(sbProfilePath, 'utf8')
    assert.match(sbProfile, /\(allow signal \(target same-sandbox\)\)/)
    assert.doesNotMatch(sbProfile, /\(allow signal \(target self\)\)/)
    assert.match(sbProfile, /\(literal "\/dev\/tty"\)/)
    assert.match(sbProfile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/)
    for (const secretPattern of [
      /\\\.morehelm\/etc/,
      /\\\.morehelm\/data/,
      /\\\.kube/,
      /\\\.docker/,
      /\\\.config\/gh/,
      /\\\.netrc/,
      /\\\.npmrc/,
      /\\\.pypirc/,
    ]) {
      assert.match(sbProfile, secretPattern, `Seatbelt profile must deny ${secretPattern}`)
    }
  }
})

test('install.sh sends sandbox metadata in /api/pair/claim, pairing_string, and hub.env', (t) => {
  const root = makeTempDir(t)
  const fakeBin = join(root, 'fake-bin')
  const curlPayloadPath = join(root, 'claim-payload.json')
  const prefix = join(root, 'prefix')
  const wsDir = join(root, 'workspace')
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(join(prefix, 'etc'), { recursive: true })
  mkdirSync(wsDir, { recursive: true })

  // Stub curl to capture the POST /api/pair/claim JSON body.
  const curlStub = join(fakeBin, 'curl')
  writeFileSync(
    curlStub,
    [
      '#!/bin/sh',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--data-binary" ]; then cat "${2#@}" > "$TEST_CLAIM_OUT"; shift 2; continue; fi',
      '  shift',
      'done',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  chmodSync(curlStub, 0o755)

  const driver = [
    'source "$INSTALL_SH"',
    'TMP_DIR="$TEST_ROOT/tmp"',
    'mkdir -p "$TMP_DIR"',
    'MODE="node"',
    'DRY_RUN=0',
    'PREFIX="$TEST_PREFIX"',
    'ETC_DIR="$TEST_PREFIX/etc"',
    'DATA_DIR="$TEST_PREFIX/data"',
    'APP_DIR="$TEST_PREFIX/src"',
    'HUB_ENV_FILE="$TEST_PREFIX/etc/hub.env"',
    'DEVICE_URL="http://127.0.0.1:18080"',
    'HUB_URL="http://127.0.0.1:8787"',
    'HUB_HOST="127.0.0.1"',
    'HUB_PORT="8787"',
    'API_KEY="test-token-0123456789abcdef0123456789abcdef"',
    'INSTANCE_SECRET_KEY="test-secret-0123456789abcdef0123456789abcdef"',
    'PAIR_HUB_URL="https://hub.example.ts.net"',
    'PAIR_CODE="PAIR-1234"',
    'SANDBOX_MODE="workspace"',
    'SANDBOX_BACKEND="auto"',
    'SANDBOX_EFFECTIVE_BACKEND="seatbelt"',
    'SANDBOX_NETWORK="none"',
    'SANDBOX_ROOT="$TEST_WS"',
    'register_with_hub',
    'printf "PAIRSTR=%s\\n" "$(pairing_string)"',
    'MODE="hub"',
    'AUTO_CONNECT_HUB_TERMINAL=1',
    'write_hub_env',
  ].join('\n')

  const res = run('/bin/bash', ['-c', driver], {
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      INSTALL_SH,
      TEST_ROOT: root,
      TEST_PREFIX: prefix,
      TEST_WS: wsDir,
      TEST_CLAIM_OUT: curlPayloadPath,
      NO_COLOR: '1',
    },
  })
  assert.equal(res.status, 0, combinedOutput(res))

  const claimJson = JSON.parse(readFileSync(curlPayloadPath, 'utf8'))
  assert.equal(claimJson.code, 'PAIR-1234')
  assert.deepEqual(claimJson.sandbox, {
    mode: 'workspace',
    backend: 'os-native',
    network: 'none',
    workspaceRoot: wsDir,
  })

  const pairMatch = combinedOutput(res).match(/PAIRSTR=morehelm-pair:([A-Za-z0-9+/=]+)/)
  assert.ok(pairMatch, `expected pairing string in output:\n${combinedOutput(res)}`)
  const pairDecoded = JSON.parse(Buffer.from(pairMatch[1], 'base64').toString('utf8'))
  assert.deepEqual(pairDecoded.sandbox, {
    mode: 'workspace',
    backend: 'os-native',
    network: 'none',
    workspaceRoot: wsDir,
  })

  const hubEnv = readFileSync(join(prefix, 'etc', 'hub.env'), 'utf8')
  assert.match(hubEnv, /MOREHELM_HUB_SANDBOX_MODE='workspace'/)
  assert.match(hubEnv, /MOREHELM_HUB_SANDBOX_BACKEND='os-native'/)
  assert.match(hubEnv, /MOREHELM_HUB_SANDBOX_NETWORK='none'/)
  assert.match(hubEnv, new RegExp(`MOREHELM_HUB_SANDBOX_ROOT='${wsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`))
})

test('install.ps1 is ASCII-only with CRLF line endings and enforces hardened sandbox & pairing guards', (t) => {
  const rawBytes = readFileSync(INSTALL_PS1)
  const hasBom =
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf
  const bodyBytes = hasBom ? rawBytes.subarray(3) : rawBytes
  const nonAscii = [...bodyBytes].filter((b) => b > 0x7f)
  assert.deepEqual(nonAscii, [], 'install.ps1 body must remain ASCII-only for Windows PowerShell 5.1')

  const ps1 = bodyBytes.toString('ascii')
  assert.equal(
    ps1.replaceAll('\r\n', '').includes('\n'),
    false,
    'install.ps1 must preserve CRLF line endings throughout',
  )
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
    /\[ValidateSet\('none',\s*'allowlist',\s*'full'\)\]\s*\[string\]\$SandboxNetwork\s*=\s*'full'/,
  )
  assert.match(ps1, /\[string\]\$SandboxRoot\s*=\s*''/)

  // Fail-closed Windows guards: os-native rejected, allowlist rejected, container+none rejected,
  // missing Docker/Podman rejected, root/home/traversal/UNC rejected.
  assert.match(ps1, /OS-native sandbox is not supported on Windows/i)
  assert.match(ps1, /requires Docker Desktop \(WSL2\) or Podman on Windows/i)
  assert.match(ps1, /Network allowlist mode is not yet enforced/i)
  assert.match(ps1, /Container sandbox does not support network ''?none''?/i)
  assert.match(ps1, /if \(\$sbNetwork -ne ''full''\)/)
  assert.match(ps1, /function Assert-ValidSandboxRoot/)
  assert.match(ps1, /function ConvertFrom-NtLinkTarget/)
  assert.match(ps1, /function Test-ContainerDaemonReady/)
  assert.match(ps1, /function Stop-StaleOpenTerminalContainer/)
  assert.match(ps1, /StartsWith\('\\\?\?\\'\)/)
  assert.match(ps1, /StartsWith\('\\\\\?\\'\)/)
  assert.match(ps1, /Assert-RuntimeSandboxPathSafe/)
  assert.match(ps1, /\(\$rawSegs -contains ''\.\.''\) -or \(\$rawSegs -contains ''\.''\)/)
  assert.match(ps1, /foreach \(\$homeVar in @\(\$env:USERPROFILE, \$env:HOME\)\)/)
  assert.match(ps1, /\$sbItem\.Attributes -band \[IO\.FileAttributes\]::ReparsePoint/)
  assert.match(ps1, /Refusing to mount filesystem root/i)
  assert.match(ps1, /Refusing to mount bare home directory/i)

  // Hardened container launch flags (Crit #2 + Med #13).
  assert.match(ps1, /''--name'',\s*''morehelm-open-terminal''/)
  assert.match(ps1, /''--entrypoint'',\s*''open-terminal''/)
  assert.match(ps1, /--cap-drop=ALL/)
  assert.match(ps1, /--security-opt=no-new-privileges/)
  assert.match(ps1, /--read-only/)
  assert.match(ps1, /\/tmp:rw,noexec,nosuid,size=512m/)
  assert.match(ps1, /\/home\/user:rw,nosuid,size=256m/)
  assert.match(ps1, /''-e'',\s*''HOME=\/tmp''/)
  assert.match(ps1, /''-e'',\s*''XDG_DATA_HOME=\/tmp\/\.local\/share''/)
  assert.match(ps1, /''-e'',\s*''XDG_STATE_HOME=\/tmp\/\.local\/state''/)
  assert.match(ps1, /''-e'',\s*''XDG_CACHE_HOME=\/tmp\/\.cache''/)
  assert.match(ps1, /--pids-limit/)
  assert.match(ps1, /--memory/)
  assert.match(ps1, /\$publishHost = if \(\$TerminalBind\.Contains\('':''\)/)
  assert.match(ps1, /Join-Path \$logDir ''terminal\.log''/)
  assert.match(ps1, /Join-Path \$runDir ''terminal\.pid''/)
  assert.match(ps1, /''-e'',\s*''OPEN_TERMINAL_API_KEY''/)
  assert.doesNotMatch(ps1, /OPEN_TERMINAL_API_KEY=\$apiKey/)
  assert.doesNotMatch(ps1, /\$dockerArgs \+= ''--network=none''/)
  assert.doesNotMatch(ps1, /@\(\$image,\s*''open-terminal'',\s*''run''/)

  // High #7: sandbox metadata persisted to hub.env, pairing string, and /api/pair/claim.
  assert.match(ps1, /MOREHELM_HUB_SANDBOX_MODE/)
  assert.match(ps1, /MOREHELM_HUB_SANDBOX_BACKEND/)
  assert.match(ps1, /MOREHELM_HUB_SANDBOX_NETWORK/)
  assert.match(ps1, /MOREHELM_HUB_SANDBOX_ROOT/)
  assert.match(ps1, /\$pairPayload = \[ordered\]@\{[^}]*sandbox = \$sandboxPayload/)
  assert.match(ps1, /\$claimBody = \[ordered\]@\{[^}]*sandbox = \$sandboxPayload/)

  // If pwsh is installed on this host, validate PowerShell AST syntax as well.
  const parserProgram = [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:MOREHELM_INSTALL_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')
  const parseRes = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', parserProgram], {
    env: { ...process.env, MOREHELM_INSTALL_PS1: INSTALL_PS1 },
  })
  if (parseRes.error && (parseRes.error as NodeJS.ErrnoException).code === 'ENOENT') {
    // pwsh is optional on macOS/Linux hosts without PowerShell 7 installed.
    return
  }
  assert.equal(parseRes.status, 0, combinedOutput(parseRes))
})

test('install.sh still creates a setup token after an install that stopped early', (t) => {
  const home = makeTempDir(t)
  mkdirSync(join(home, '.morehelm', 'data'), { recursive: true })
  const res = run('bash', [INSTALL_SH, '--dry-run', '--non-interactive'], {
    env: { PATH: process.env.PATH, HOME: home, NO_COLOR: '1' },
  })
  assert.equal(res.status, 0, combinedOutput(res))
  assert.match(combinedOutput(res), /First-run setup token \(shown once\)/)
})
