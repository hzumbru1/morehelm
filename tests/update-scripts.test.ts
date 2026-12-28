import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const UPDATE_SH = join(PROJECT_ROOT, 'scripts/update/update.sh')
const UPDATE_PS1 = join(PROJECT_ROOT, 'scripts/update/update.ps1')
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const REAL_NODE = process.execPath

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'morehelm-update-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 30_000,
    ...options,
  })
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function createFixture(t, options = {}) {
  const root = temporaryDirectory(t)
  const prefix = join(root, 'prefix with spaces')
  const source = join(prefix, 'src')
  const app = options.legacyLayout ? join(source, 'morehelm') : source
  const data = join(prefix, "data $literal 'quoted'")
  const etc = join(prefix, 'etc')
  const nodeBin = join(prefix, 'node', 'bin')
  const state = join(root, 'state')
  const fakeBin = join(root, 'fake-bin')
  const commandLog = join(root, 'commands.log')
  const marker = join(root, 'env-command-must-not-run')
  for (const directory of [app, data, etc, nodeBin, state, fakeBin]) {
    mkdirSync(directory, { recursive: true })
  }
  mkdirSync(join(app, 'apps', 'server'), { recursive: true })
  mkdirSync(join(app, 'apps', 'web', 'dist'), { recursive: true })
  writeFileSync(join(app, 'package.json'), '{"name":"morehelm","private":true}\n')
  writeFileSync(join(app, 'package-lock.json'), '{"lockfileVersion":3}\n')
  writeFileSync(join(app, 'apps', 'server', 'package.json'), '{"name":"server"}\n')
  writeFileSync(join(app, 'apps', 'web', 'dist', 'index.html'), 'test bundle\n')
  // The updater's Open Terminal step reads its pin from the checkout's
  // installer; a real checkout always has it, so the fixture carries the
  // same pin line (copied from the real installer, never re-typed).
  if (!options.omitInstaller) {
    const realInstaller = readFileSync(join(PROJECT_ROOT, 'scripts/install/install.sh'), 'utf8')
    const pinLine = realInstaller.match(/^OPEN_TERMINAL_VERSION="[^"]+"/m)?.[0] ?? 'OPEN_TERMINAL_VERSION="0.0.0"'
    mkdirSync(join(app, 'scripts', 'install'), { recursive: true })
    writeFileSync(join(app, 'scripts', 'install', 'install.sh'), `#!/bin/sh\n${pinLine}\n`)
  }
  writeFileSync(join(data, 'original.txt'), 'old database contents\n')

  const databaseUrl = options.postgres
    ? 'postgres://morehelm:super-secret-do-not-print@127.0.0.1:5432/morehelm'
    : `pglite://${data}`
  const env = [
    "PORT='8877'",
    `DATABASE_URL=${shellQuote(databaseUrl)}`,
    "OIDC_CLIENT_SECRET='super-secret-do-not-print'",
    `UNRELATED_SECRET=${shellQuote(`$(touch ${marker})`)}`,
    '',
  ].join('\n')
  writeFileSync(join(etc, 'hub.env'), env, { mode: 0o600 })

  // The updater prefers its bundled Node and the npm next to it. Point Node at
  // the real executable but replace npm with a fake so no real build can run.
  symlinkSync(REAL_NODE, join(nodeBin, 'node'))
  writeExecutable(join(nodeBin, 'npm'), `#!/bin/sh
printf 'npm' >> "$TEST_COMMAND_LOG"
printf ' %s' "$@" >> "$TEST_COMMAND_LOG"
printf '\n' >> "$TEST_COMMAND_LOG"
case " $* " in
  *" run build "*)
    if [ -n "\${TEST_DATA_DIR:-}" ] && [ ! -e "$TEST_STATE/build-ran" ]; then
      : > "$TEST_STATE/build-ran"
      printf 'failed new database contents\n' > "$TEST_DATA_DIR/original.txt"
      printf 'preserve me\n' > "$TEST_DATA_DIR/failed-new.txt"
    fi
    ;;
esac
exit 0
`)

  const fakeCommands = {
    git: `#!/bin/sh
printf 'git' >> "$TEST_COMMAND_LOG"
printf ' %s' "$@" >> "$TEST_COMMAND_LOG"
printf '\n' >> "$TEST_COMMAND_LOG"
exec "$REAL_GIT" "$@"
`,
    launchctl: `#!/bin/sh
printf 'launchctl %s\n' "$*" >> "$TEST_COMMAND_LOG"
exit 0
`,
    systemctl: `#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$TEST_COMMAND_LOG"
exit 0
`,
    uname: `#!/bin/sh
if [ "\${1:-}" = "-s" ] && [ -n "\${TEST_UNAME_S:-}" ]; then printf '%s\n' "$TEST_UNAME_S"; exit 0; fi
exec /usr/bin/uname "$@"
`,
    curl: `#!/bin/sh
printf 'curl %s\n' "$*" >> "$TEST_COMMAND_LOG"
if [ "\${TEST_FAIL_FIRST_HEALTH:-0}" = "1" ] && [ ! -e "$TEST_STATE/health-failed" ]; then
  : > "$TEST_STATE/health-failed"
  exit 22
fi
exit 0
`,
    sleep: `#!/bin/sh
printf 'sleep %s\n' "$*" >> "$TEST_COMMAND_LOG"
exit 0
`,
    pg_dump: `#!/bin/sh
printf 'pg_dump (arguments redacted by test)\n' >> "$TEST_COMMAND_LOG"
for argument in "$@"; do
  case "$argument" in --file=*) printf 'test pg dump\n' > "\${argument#--file=}" ;; esac
done
exit 0
`,
    pg_restore: `#!/bin/sh
printf 'pg_restore (arguments redacted by test)\n' >> "$TEST_COMMAND_LOG"
exit 0
`,
  }
  for (const [name, content] of Object.entries(fakeCommands)) {
    writeExecutable(join(fakeBin, name), content)
  }

  assert.equal(run(REAL_GIT, ['init', '-q', '-b', 'main', source]).status, 0)
  assert.equal(run(REAL_GIT, ['-C', source, 'config', 'user.email', 'update-test@example.invalid']).status, 0)
  assert.equal(run(REAL_GIT, ['-C', source, 'config', 'user.name', 'Update Test']).status, 0)
  assert.equal(run(REAL_GIT, ['-C', source, 'add', '--', '.']).status, 0)
  assert.equal(run(REAL_GIT, ['-C', source, 'commit', '-q', '-m', 'fixture']).status, 0)
  const oldCommit = run(REAL_GIT, ['-C', source, 'rev-parse', 'HEAD']).stdout.trim()

  const environment = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    REAL_GIT,
    TEST_COMMAND_LOG: commandLog,
    TEST_STATE: state,
    TEST_DATA_DIR: data,
    TEST_UNAME_S: 'Darwin',
    MOREHELM_HEALTH_TIMEOUT: '1',
  }
  return { root, prefix, source, app, data, etc, state, commandLog, marker, oldCommit, environment }
}

function readCommandLog(fixture) {
  return existsSync(fixture.commandLog) ? readFileSync(fixture.commandLog, 'utf8') : ''
}

function updaterOutput(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`
}

test('update.sh passes bash syntax validation', () => {
  const result = run('bash', ['-n', UPDATE_SH])
  assert.equal(result.status, 0, updaterOutput(result))
})

test('dry-run parses quoted env safely, plans all steps, and changes nothing', (t) => {
  const fixture = createFixture(t)
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /\[dry-run\]/)
  assert.match(output, /git pull --ff-only/)
  assert.match(output, /ci --include=dev/)
  assert.match(output, /run typecheck/)
  assert.match(output, /run build -w apps\/web/)
  assert.match(output, /http:\/\/127\.0\.0\.1:8877\/health/)
  assert.match(output, /database backup mode: pglite/)
  assert.doesNotMatch(output, /super-secret-do-not-print/)
  assert.equal(existsSync(fixture.marker), false, 'hub.env must never be executed')
  assert.equal(existsSync(join(fixture.prefix, 'backups')), false)
  assert.equal(existsSync(join(fixture.prefix, '.update-lock')), false)
  const commands = readCommandLog(fixture)
  assert.doesNotMatch(commands, /^(npm|launchctl|systemctl|curl|sleep|pg_dump|pg_restore)/m)
  const status = run(REAL_GIT, ['-C', fixture.source, 'status', '--porcelain', '--untracked-files=all'])
  assert.equal(status.stdout.trim(), '', 'dry-run left checkout dirty')
})

test('legacy morehelm/ subdirectory checkout layout still works in dry-run', (t) => {
  const fixture = createFixture(t, { legacyLayout: true })
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /app: .*\/morehelm/)
  assert.match(output, /git pull --ff-only/)
  assert.match(output, /run build -w apps\/web/)
})

test('missing installer in the checkout skips the Open Terminal update instead of failing', (t) => {
  const fixture = createFixture(t, { omitInstaller: true })
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /Updating Open Terminal to the pinned version/)
  assert.match(output, /could not read OPEN_TERMINAL_VERSION from .*scripts\/install\/install\.sh; skipping the Open Terminal update/)
})

test('PostgreSQL dry-run redacts the connection string and requires no backup tools', (t) => {
  const fixture = createFixture(t, { postgres: true })
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /database backup mode: postgres/)
  assert.match(output, /pg_dump the current database/)
  assert.match(output, /connection string redacted/)
  assert.doesNotMatch(output, /super-secret-do-not-print|postgres:\/\/morehelm/)
  assert.equal(existsSync(join(fixture.prefix, 'backups')), false)
})

test('unsafe prefix and dirty checkout fail before creating backups', (t) => {
  const fixture = createFixture(t)
  const rootResult = run('bash', [UPDATE_SH, '--prefix', '/', '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  assert.notEqual(rootResult.status, 0)
  assert.match(updaterOutput(rootResult), /dedicated directory/)

  writeFileSync(join(fixture.source, 'untracked-change.txt'), 'not clean\n')
  const dirtyResult = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--dry-run'], {
    env: fixture.environment,
  })
  assert.notEqual(dirtyResult.status, 0)
  assert.match(updaterOutput(dirtyResult), /not clean/)
  assert.equal(existsSync(join(fixture.prefix, 'backups')), false)
  assert.equal(existsSync(join(fixture.prefix, '.update-lock')), false)
})

test('health failure rolls back source/config/PGlite and preserves failed data', (t) => {
  const fixture = createFixture(t)
  fixture.environment.TEST_UNAME_S = 'Linux'
  fixture.environment.TEST_FAIL_FIRST_HEALTH = '1'
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--no-pull'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.notEqual(result.status, 0, 'a failed new health check must return nonzero')
  assert.match(output, /Update failed; rolling back/)
  assert.match(output, /rollback completed and the old version is healthy/)
  assert.doesNotMatch(output, /super-secret-do-not-print/)

  const backupsRoot = join(fixture.prefix, 'backups')
  const backups = readdirSync(backupsRoot)
  assert.equal(backups.length, 1)
  const backup = join(backupsRoot, backups[0])
  assert.match(backups[0], /^\d{8}T\d{6}Z-/)
  assert.equal(readFileSync(join(fixture.data, 'original.txt'), 'utf8'), 'old database contents\n')
  assert.equal(existsSync(join(fixture.data, 'failed-new.txt')), false)
  assert.equal(readFileSync(join(backup, 'pglite', 'original.txt'), 'utf8'), 'old database contents\n')
  assert.equal(readFileSync(join(backup, 'failed-pglite', 'original.txt'), 'utf8'), 'failed new database contents\n')
  assert.equal(readFileSync(join(backup, 'failed-pglite', 'failed-new.txt'), 'utf8'), 'preserve me\n')
  assert.match(readFileSync(join(backup, 'update.meta'), 'utf8'), /rollback_complete=1/)
  assert.equal(existsSync(join(fixture.prefix, '.update-lock')), false)

  const commands = readCommandLog(fixture)
  assert.match(commands, new RegExp(`git checkout --force -B main ${fixture.oldCommit}`))
  assert.match(commands, /systemctl --user stop morehelm-server\.service/)
  assert.match(commands, /systemctl --user restart morehelm-server\.service/)
  assert.doesNotMatch(commands, /open-terminal/i)
  assert.equal((commands.match(/^npm ci --include=dev$/gm) || []).length, 2, 'new and rollback builds both ran npm ci')
  assert.equal((commands.match(/^npm run typecheck$/gm) || []).length, 2)
  assert.equal((commands.match(/^npm run build -w apps\/web$/gm) || []).length, 2)
  const head = run(REAL_GIT, ['-C', fixture.source, 'rev-parse', 'HEAD']).stdout.trim()
  assert.equal(head, fixture.oldCommit)
})

test('successful no-pull update retains its backup without a rollback checkout', (t) => {
  const fixture = createFixture(t)
  fixture.environment.TEST_UNAME_S = 'Linux'
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--no-pull'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /Update complete/)
  assert.doesNotMatch(output, /rolling back/)
  const backups = readdirSync(join(fixture.prefix, 'backups'))
  assert.equal(backups.length, 1)
  const backup = join(fixture.prefix, 'backups', backups[0])
  const metadata = readFileSync(join(backup, 'update.meta'), 'utf8')
  assert.match(metadata, /update_complete=1/)
  assert.doesNotMatch(metadata, /rollback_complete=1/)
  assert.equal(readFileSync(join(backup, 'pglite', 'original.txt'), 'utf8'), 'old database contents\n')
  assert.equal(readFileSync(join(fixture.data, 'original.txt'), 'utf8'), 'failed new database contents\n')
  assert.equal(existsSync(join(backup, 'failed-pglite')), false)
  assert.equal(existsSync(join(fixture.prefix, '.update-lock')), false)
  assert.doesNotMatch(readCommandLog(fixture), /git checkout/)
})

test('PostgreSQL health failure preserves a separate failed dump before restore', (t) => {
  const fixture = createFixture(t, { postgres: true })
  fixture.environment.TEST_UNAME_S = 'Linux'
  fixture.environment.TEST_FAIL_FIRST_HEALTH = '1'
  const result = run('bash', [UPDATE_SH, '--prefix', fixture.prefix, '--source', fixture.source, '--no-pull'], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.notEqual(result.status, 0)
  assert.match(output, /rollback completed and the old version is healthy/)
  assert.doesNotMatch(output, /super-secret-do-not-print|postgres:\/\/morehelm/)
  const backups = readdirSync(join(fixture.prefix, 'backups'))
  assert.equal(backups.length, 1)
  const backup = join(fixture.prefix, 'backups', backups[0])
  assert.equal(readFileSync(join(backup, 'postgres.dump'), 'utf8'), 'test pg dump\n')
  assert.equal(readFileSync(join(backup, 'failed-postgres.dump'), 'utf8'), 'test pg dump\n')
  const commands = readCommandLog(fixture)
  assert.equal((commands.match(/^pg_dump \(arguments redacted by test\)$/gm) || []).length, 2)
  assert.equal((commands.match(/^pg_restore \(arguments redacted by test\)$/gm) || []).length, 1)
  assert.equal(existsSync(join(fixture.prefix, '.update-lock')), false)
})

test('update.ps1 is ASCII-only and keeps destructive operations narrowly scoped', () => {
  const bytes = readFileSync(UPDATE_PS1)
  const nonAscii = [...bytes].filter((byte) => byte > 0x7f)
  assert.deepEqual(nonAscii, [], 'PowerShell file must be ASCII-only for Windows PowerShell 5.1')
  const content = bytes.toString('ascii')
  assert.match(content, /#Requires -Version 5\.1/)
  assert.match(content, /\$ServerTaskName = 'MoreHelm Server'/)
  assert.match(content, /Invoke-NativeInDirectory.*git/s)
  assert.doesNotMatch(content, /Remove-Item[^\n]*-Recurse/)
  const removals = content.split('\n').filter((line) => /^\s*Remove-Item\b/.test(line))
  assert.equal(removals.length, 1, 'only the verified non-recursive update-lock cleanup may remove anything')
  assert.match(removals[0], /-LiteralPath \$script:LockDir -Force/)
})

test('PowerShell parser accepts update.ps1 when pwsh is available', (t) => {
  const parserProgram = [
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseFile($env:MOREHELM_UPDATE_PS1, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }',
  ].join('; ')
  const result = run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', parserProgram], {
    env: { ...process.env, MOREHELM_UPDATE_PS1: UPDATE_PS1 },
  })
  if (result.error && result.error.code === 'ENOENT') {
    t.skip('pwsh is not available; run the parser check on Windows PowerShell 5.1 or PowerShell 7')
    return
  }
  assert.equal(result.status, 0, updaterOutput(result))
})

/* ------------------------------------------------------ docker-update ---- */

const DOCKER_UPDATE_SH = join(PROJECT_ROOT, 'scripts/docker-update.sh')

function createDockerUpdateFixture(t, failHealthTimes) {
  const root = temporaryDirectory(t)
  const appDir = join(root, 'checkout')
  const scriptsDir = join(appDir, 'scripts')
  const fakeBin = join(root, 'fake-bin')
  const state = join(root, 'state')
  const commandLog = join(root, 'commands.log')
  mkdirSync(scriptsDir, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(
    join(scriptsDir, 'docker-update.sh'),
    readFileSync(DOCKER_UPDATE_SH, 'utf8'),
  )
  writeFileSync(join(appDir, 'docker-compose.yml'), 'services: {}\n')
  writeFileSync(
    join(appDir, '.env'),
    "MOREHELM_PORT='18999'\nPOSTGRES_PASSWORD=test\nINSTANCE_SECRET_KEY=test\n",
  )

  writeExecutable(join(fakeBin, 'docker'), `#!/bin/sh
printf 'docker' >> "$TEST_COMMAND_LOG"
printf ' %s' "$@" >> "$TEST_COMMAND_LOG"
printf '\\n' >> "$TEST_COMMAND_LOG"
if [ "$1" = "compose" ]; then
  case "$2" in
    version) exit 0 ;;
    ps)
      case " $* " in
        *" -q "*) printf 'fakecontainer123\\n' ;;
      esac
      exit 0 ;;
    pull|up|logs) exit 0 ;;
  esac
  exit 0
fi
case "$1" in
  inspect) printf 'sha256:oldimage\\n'; exit 0 ;;
  tag) exit 0 ;;
  image) exit 0 ;;
esac
exit 0
`)
  // Not a git checkout: the script must skip the pull on its own.
  writeExecutable(join(fakeBin, 'git'), `#!/bin/sh
printf 'git %s\\n' "$*" >> "$TEST_COMMAND_LOG"
exit 128
`)
  writeExecutable(join(fakeBin, 'curl'), `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$TEST_COMMAND_LOG"
count=0
if [ -e "$TEST_STATE/curl-count" ]; then count=$(cat "$TEST_STATE/curl-count"); fi
count=$((count + 1))
printf '%s' "$count" > "$TEST_STATE/curl-count"
if [ "$count" -le ${failHealthTimes} ]; then exit 22; fi
exit 0
`)
  writeExecutable(join(fakeBin, 'sleep'), '#!/bin/sh\nexit 0\n')

  const environment = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    TEST_COMMAND_LOG: commandLog,
    TEST_STATE: state,
  }
  return { root, appDir, commandLog, environment }
}

test('docker-update.sh passes sh syntax validation', () => {
  const result = run('sh', ['-n', DOCKER_UPDATE_SH])
  assert.equal(result.status, 0, result.stderr)
})

test('docker-update saves a rollback tag before rebuilding and exits 0 when healthy (C16)', (t) => {
  const fixture = createDockerUpdateFixture(t, 0)
  const result = run('sh', [join(fixture.appDir, 'scripts', 'docker-update.sh')], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /rollback point saved: morehelm:rollback/)
  const log = readCommandLog(fixture)
  const tagIndex = log.indexOf('docker tag sha256:oldimage morehelm:rollback')
  const rebuildIndex = log.indexOf('docker compose up -d --build')
  assert.ok(tagIndex >= 0, `rollback tag missing from the command log:\n${log}`)
  assert.ok(rebuildIndex > tagIndex, 'the rollback tag must be saved before the rebuild replaces the image')
  assert.ok(!log.includes('docker compose up -d --no-build'), 'a healthy update never restores')
})

test('docker-update rolls back to the previous image when the update never becomes healthy (C16)', (t) => {
  // The first health budget is 60 polls (120 s at 2 s steps); fail all of
  // them, then let the rollback's first poll succeed.
  const fixture = createDockerUpdateFixture(t, 60)
  const result = run('sh', [join(fixture.appDir, 'scripts', 'docker-update.sh')], {
    env: fixture.environment,
  })
  const output = updaterOutput(result)
  assert.equal(result.status, 5, output)
  assert.match(output, /rolling back to morehelm:rollback/)
  assert.match(output, /rollback complete/)
  const log = readCommandLog(fixture)
  const rebuildIndex = log.indexOf('docker compose up -d --build')
  const restoreTagIndex = log.indexOf('docker tag morehelm:rollback morehelm:local')
  const restoreUpIndex = log.indexOf('docker compose up -d --no-build')
  assert.ok(restoreTagIndex > rebuildIndex, 'the restore must follow the failed update')
  assert.ok(restoreUpIndex > restoreTagIndex, 'the restore restarts from the saved tag without rebuilding')
})

test('update.ps1 extracts the Open Terminal pin with a single-quoted pattern (C17)', () => {
  const ps1 = readFileSync(UPDATE_PS1, 'utf8')
  // Inside a double-quoted PowerShell string, $OpenTerminalVersion expands
  // (to nothing — update.ps1 never assigns it) before Select-String sees
  // the pattern, so the pin lookup could never match the installer's line
  // and Windows OT updates were silently always skipped.
  assert.ok(
    ps1.includes("-Pattern '^\\$OpenTerminalVersion = ''([0-9.]+)'''"),
    'the pin pattern must be single-quoted, with the inner quotes doubled',
  )
  assert.ok(
    !/-Pattern\s+"[^"\n]*OpenTerminalVersion/.test(ps1),
    'the pin pattern must not sit in a double-quoted (expanding) string',
  )
  // The pattern as PowerShell will pass it must match the installer's pin
  // line, and the two installers' pins must agree.
  const installerPs1 = readFileSync(join(PROJECT_ROOT, 'scripts/install/install.ps1'), 'utf8')
  const pinMatch = installerPs1.match(/^\$OpenTerminalVersion = '([0-9.]+)'/m)
  assert.ok(pinMatch, 'the install.ps1 pin line must match the extraction pattern')
  const installerSh = readFileSync(join(PROJECT_ROOT, 'scripts/install/install.sh'), 'utf8')
  const shellPin = installerSh.match(/^OPEN_TERMINAL_VERSION="([0-9.]+)"/m)
  assert.ok(shellPin, 'the install.sh pin must be readable')
  assert.equal(pinMatch[1], shellPin[1])
})

test('Windows & macOS installers guard PowerShell stderr, hide console windows, and expose OpenCode PATH', () => {
  const installPs1 = readFileSync(join(PROJECT_ROOT, 'scripts/install/install.ps1'), 'utf8')
  const windowsTaskPs1 = readFileSync(join(PROJECT_ROOT, 'scripts/install/windows-task.ps1'), 'utf8')
  const installSh = readFileSync(join(PROJECT_ROOT, 'scripts/install/install.sh'), 'utf8')
  const desktopMainRs = readFileSync(
    join(PROJECT_ROOT, 'apps/desktop/src-tauri/src/main.rs'),
    'utf8',
  )

  assert.match(installPs1, /function Invoke-NativeCapture/, 'install.ps1 must wrap native tools with Invoke-NativeCapture')
  assert.match(installPs1, /Invoke-NativeCapture\s+\$uv\s+@\('tool',\s*'list'\)/, 'uv tool list must not terminate on PowerShell 5.1 stderr')
  assert.match(installPs1, /Install-StartupFallback/, 'install.ps1 must include non-admin Startup-folder fallback')
  assert.match(installPs1, /wscript\.exe/, 'install.ps1 must launch background tasks via wscript.exe so Windows Terminal stays hidden')
  assert.match(windowsTaskPs1, /\.opencode\\bin/, 'windows-task.ps1 must add ~/.opencode/bin to Open Terminal PATH')
  assert.match(installSh, /\$HOME\/\.opencode\/bin/, 'install.sh must add $HOME/.opencode/bin to service PATH')
  assert.match(
    desktopMainRs,
    /windows_subsystem = "windows"/,
    'Tauri desktop main.rs must suppress console window on Windows release builds',
  )
})

test('update.sh waits for launchd to finish stopping the server before loading it again', () => {
  const script = readFileSync(join(import.meta.dirname, '../scripts/update/update.sh'), 'utf8')
  const stop = script.slice(script.indexOf('stop_service()'), script.indexOf('start_service()'))
  assert.match(stop, /bootout[\s\S]*while launchctl print/)
})
