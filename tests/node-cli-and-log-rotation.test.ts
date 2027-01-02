import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const execFileAsync = promisify(execFile)
const REPO = resolve(import.meta.dirname, '..')
const readRepo = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

function assertAsciiOnly(relPath: string): void {
  const content = readRepo(relPath)
  const stripped = content.startsWith('\uFEFF') ? content.slice(1) : content
  const nonAscii = [...stripped].filter((ch) => ch.charCodeAt(0) > 0x7f)
  assert.deepEqual(nonAscii, [], `${relPath} must stay strictly ASCII-only for PowerShell 5.1`)
}

describe('Node-side morehelm-node CLI and bounded log rotation (#232)', () => {
  it('install.sh and morehelm-node.sh pass bash -n and use exact real service names', () => {
    const installShPath = resolve(REPO, 'scripts/install/install.sh')
    const nodeCliPath = resolve(REPO, 'scripts/install/morehelm-node.sh')
    if (process.platform !== 'win32') {
      execFileSync('bash', ['-n', installShPath], { stdio: 'pipe' })
      execFileSync('bash', ['-n', nodeCliPath], { stdio: 'pipe' })
    }

    const nodeSh = readRepo('scripts/install/morehelm-node.sh')
    assert.match(nodeSh, /TERMINAL_LABEL="dev\.morehelm\.open-terminal"/)
    assert.match(nodeSh, /TERMINAL_UNIT="morehelm-open-terminal\.service"/)
    assert.match(nodeSh, /# MoreHelm node helper CLI/)

    const installSh = readRepo('scripts/install/install.sh')
    assert.match(installSh, /NODE_CLI_SCRIPT="\$BIN_DIR\/morehelm-node"/)
    assert.match(installSh, /install_node_cli\(\)/)
    assert.match(installSh, /rotate_log_if_needed\(\)/)
    assert.match(installSh, /MOREHELM_LOG_MAX_BYTES:-10485760/)
    assert.match(installSh, /MOREHELM_LOG_MAX_BACKUPS:-3/)
    assert.match(installSh, /tunnel\.log/)

    // Hub serves /install/morehelm-node.sh for piped --mode node installs
    const appTs = readRepo('apps/server/src/app.ts')
    assert.match(appTs, /route:\s*'\/install\/morehelm-node\.sh',\s*file:\s*'morehelm-node\.sh'/)
    const manifest = readRepo('apps/server/test/registers/route-manifest.ts')
    assert.match(manifest, /'\/install\/morehelm-node\.sh'/)
  })

  it('install.ps1, windows-task.ps1, and morehelm-node.ps1 stay strictly ASCII-only and wire node CLI + bounded log rotation', () => {
    assertAsciiOnly('scripts/install/install.ps1')
    assertAsciiOnly('scripts/install/windows-task.ps1')
    assertAsciiOnly('scripts/install/morehelm-node.ps1')

    const installPs1 = readRepo('scripts/install/install.ps1')
    assert.match(installPs1, /bin\\morehelm-node\.ps1/)
    assert.match(installPs1, /scripts\\install\\morehelm-node\.ps1/)
    assert.match(installPs1, /Invoke-BoundedLogRotation/)

    const taskPs1 = readRepo('scripts/install/windows-task.ps1')
    assert.match(taskPs1, /function Invoke-BoundedLogRotation/)
    assert.match(taskPs1, /\[long\]\$MaxBytes = 10485760/)
    assert.match(taskPs1, /\[int\]\$MaxBackups = 3/)
    assert.match(taskPs1, /ReparsePoint/)

    const nodePs1 = readRepo('scripts/install/morehelm-node.ps1')
    assert.match(nodePs1, /\$TerminalTaskName = 'MoreHelm Open Terminal'/)
    assert.match(nodePs1, /# MoreHelm node helper CLI/)
    assert.match(nodePs1, /Invoke-StatusCommand/)
    assert.match(nodePs1, /Invoke-DoctorCommand/)
    assert.match(nodePs1, /Invoke-LogsCommand/)
    assert.match(nodePs1, /Invoke-RestartCommand/)
  })

  it('morehelm-node.sh status/doctor redact all secrets, logs honors --lines, and restart --dry-run targets the real service', async () => {
    if (process.platform === 'win32') return

    const nodeCliPath = resolve(REPO, 'scripts/install/morehelm-node.sh')
    const dir = mkdtempSync(join(tmpdir(), 'mh-node-cli-test-'))
    const healthServer = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      await new Promise<void>((resolveListen) => healthServer.listen(0, '127.0.0.1', resolveListen))
      const port = (healthServer.address() as AddressInfo).port

      const secrets = {
        otKey: 'ot-super-secret-api-key-9876543210',
        tunnelKey: 'tun-super-secret-token-abcdef123456',
        cfId: 'cf-client-id-secret-value-xyz',
        cfSecret: 'cf-client-secret-value-do-not-print',
        urlPass: 'url-embedded-pass-do-not-print',
        urlQuery: 'leak-query-token-value',
        hubSecret: 'hub-instance-secret-key-do-not-print',
        setupToken: 'hub-setup-token-do-not-print',
      }

      mkdirSync(join(dir, 'etc'), { recursive: true })
      mkdirSync(join(dir, 'bin'), { recursive: true })
      mkdirSync(join(dir, 'logs'), { recursive: true })

      const otEnvPath = join(dir, 'etc', 'open-terminal.env')
      writeFileSync(
        otEnvPath,
        [
          `OPEN_TERMINAL_API_KEY='${secrets.otKey}'`,
          `OPEN_TERMINAL_HOST='127.0.0.1'`,
          `OPEN_TERMINAL_PORT='${port}'`,
          `MOREHELM_SANDBOX_MODE='none'`,
        ].join('\n') + '\n',
      )
      chmodSync(otEnvPath, 0o600)

      const tunnelKeyPath = join(dir, 'tunnel.key')
      writeFileSync(tunnelKeyPath, `${secrets.tunnelKey}\n`)
      chmodSync(tunnelKeyPath, 0o600)

      const tunnelEnvPath = join(dir, 'etc', 'tunnel.env')
      writeFileSync(
        tunnelEnvPath,
        [
          `MOREHELM_HUB_URL='https://user:${secrets.urlPass}@hub.example.com?token=${secrets.urlQuery}'`,
          `MOREHELM_DEVICE_ID='dev-node-42'`,
          `CF_ACCESS_CLIENT_ID='${secrets.cfId}'`,
          `CF_ACCESS_CLIENT_SECRET='${secrets.cfSecret}'`,
        ].join('\n') + '\n',
      )
      chmodSync(tunnelEnvPath, 0o600)

      const hubEnvPath = join(dir, 'etc', 'hub.env')
      writeFileSync(
        hubEnvPath,
        [
          `INSTANCE_SECRET_KEY='${secrets.hubSecret}'`,
          `MOREHELM_SETUP_TOKEN='${secrets.setupToken}'`,
        ].join('\n') + '\n',
      )
      chmodSync(hubEnvPath, 0o600)

      // Executable stubs for open-terminal, morehelm-terminal, node-tunnel.mjs
      for (const rel of ['bin/open-terminal', 'bin/morehelm-terminal']) {
        const p = join(dir, rel)
        writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n')
        chmodSync(p, 0o755)
      }
      writeFileSync(join(dir, 'bin', 'node-tunnel.mjs'), '// stub\n')

      writeFileSync(join(dir, 'logs', 'open-terminal.log'), 'ot-line-1\not-line-2\not-line-3\n')
      writeFileSync(join(dir, 'logs', 'tunnel.log'), 'tun-line-1\ntun-line-2\n')

      // 1) status (async so in-process healthServer can respond)
      const { stdout: statusOut } = await execFileAsync('bash', [nodeCliPath, '--prefix', dir, 'status'], {
        encoding: 'utf8',
      })
      assert.match(statusOut, /MoreHelm Node Status/)
      assert.match(statusOut, /transport:\s+tunnel/)
      assert.match(statusOut, /healthy \(HTTP 200/)
      assert.match(statusOut, /tunnel key:\s+present \(redacted\)/)
      assert.match(statusOut, /dev-node-42/)
      for (const [name, val] of Object.entries(secrets)) {
        assert.equal(statusOut.includes(val), false, `status leaked secret ${name}`)
      }

      // 2) doctor (async so in-process healthServer can respond)
      const { stdout: doctorStdout, stderr: doctorStderr } = await execFileAsync(
        'bash',
        [nodeCliPath, '--prefix', dir, 'doctor'],
        { encoding: 'utf8' },
      )
      const doctorOut = `${doctorStdout}${doctorStderr}`
      assert.match(doctorOut, /OPEN_TERMINAL_API_KEY is configured \(redacted\)/)
      assert.match(doctorOut, /tunnel\.key present \(mode 600, redacted\)/)
      assert.match(doctorOut, /Cloudflare Access service token configured \(redacted\)/)
      assert.match(doctorOut, /Open Terminal health: healthy \(HTTP 200/)
      for (const [name, val] of Object.entries(secrets)) {
        assert.equal(doctorOut.includes(val), false, `doctor leaked secret ${name}`)
      }

      // 3) logs --lines N
      const otLogs = execFileSync(
        'bash',
        [nodeCliPath, '--prefix', dir, 'logs', '--lines', '2', '--target', 'open-terminal'],
        { encoding: 'utf8' },
      )
      assert.equal(otLogs.trim(), 'ot-line-2\not-line-3')

      const tunLogs = execFileSync(
        'bash',
        [nodeCliPath, '--prefix', dir, 'logs', '--lines=1', '--target=tunnel'],
        { encoding: 'utf8' },
      )
      assert.equal(tunLogs.trim(), 'tun-line-2')

      // Invalid --lines rejected
      const badLines = spawnSync('bash', [nodeCliPath, '--prefix', dir, 'logs', '--lines', '0'], {
        encoding: 'utf8',
      })
      assert.notEqual(badLines.status, 0)

      // 4) restart --dry-run
      const restartOut = execFileSync('bash', [nodeCliPath, '--prefix', dir, 'restart', '--dry-run'], {
        encoding: 'utf8',
      })
      if (process.platform === 'darwin') {
        assert.match(restartOut, /launchctl kickstart -k gui\/\d+\/dev\.morehelm\.open-terminal/)
      } else if (process.platform === 'linux') {
        assert.match(restartOut, /systemctl --user restart morehelm-open-terminal\.service/)
      }
    } finally {
      await new Promise<void>((resolveClose) => healthServer.close(() => resolveClose()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rotate_log_if_needed enforces size threshold, keeps max 3 backups (.1/.2/.3), and refuses symlinks', () => {
    if (process.platform === 'win32') return

    const sh = readRepo('scripts/install/install.sh')
    const fnStart = sh.indexOf('rotate_log_if_needed() {')
    assert.ok(fnStart > 0, 'must find rotate_log_if_needed in install.sh')
    const fnEnd = sh.indexOf('\n}\n', fnStart)
    assert.ok(fnEnd > fnStart)
    const rotateFn = sh.slice(fnStart, fnEnd + 3)

    const dir = mkdtempSync(join(tmpdir(), 'mh-log-rot-test-'))
    try {
      const helperPath = join(dir, 'rotate.sh')
      writeFileSync(
        helperPath,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          rotateFn,
          'rotate_log_if_needed "$1" "$2" "$3" || exit 0',
        ].join('\n'),
      )
      chmodSync(helperPath, 0o755)

      const logFile = join(dir, 'open-terminal.log')

      // 1) Below threshold (100 <= 1024): NOT rotated
      writeFileSync(logFile, 'A'.repeat(100))
      execFileSync('bash', [helperPath, logFile, '1024', '3'])
      assert.equal(existsSync(`${logFile}.1`), false)
      assert.equal(readFileSync(logFile, 'utf8'), 'A'.repeat(100))

      // 2) Above threshold (1200 > 1024): rotated to .1, fresh mode-600 empty log created
      writeFileSync(logFile, 'B'.repeat(1200))
      execFileSync('bash', [helperPath, logFile, '1024', '3'])
      assert.equal(statSync(logFile).size, 0)
      assert.equal(statSync(logFile).mode & 0o777, 0o600)
      assert.equal(readFileSync(`${logFile}.1`, 'utf8'), 'B'.repeat(1200))

      // 3) Repeated rotations shift .1 -> .2 -> .3 and cap at 3 backups (no .4)
      writeFileSync(logFile, 'C'.repeat(1200))
      execFileSync('bash', [helperPath, logFile, '1024', '3'])
      writeFileSync(logFile, 'D'.repeat(1200))
      execFileSync('bash', [helperPath, logFile, '1024', '3'])
      writeFileSync(logFile, 'E'.repeat(1200))
      execFileSync('bash', [helperPath, logFile, '1024', '3'])

      assert.equal(readFileSync(`${logFile}.1`, 'utf8'), 'E'.repeat(1200))
      assert.equal(readFileSync(`${logFile}.2`, 'utf8'), 'D'.repeat(1200))
      assert.equal(readFileSync(`${logFile}.3`, 'utf8'), 'C'.repeat(1200))
      assert.equal(existsSync(`${logFile}.4`), false, 'must never keep more than 3 backups')

      // 4) Symlink-safety: log file itself is a symlink -> refused, target untouched
      const victim = join(dir, 'victim.txt')
      writeFileSync(victim, 'V'.repeat(2000))
      const symLog = join(dir, 'sym.log')
      symlinkSync(victim, symLog)
      execFileSync('bash', [helperPath, symLog, '1024', '3'])
      assert.equal(lstatSync(symLog).isSymbolicLink(), true)
      assert.equal(existsSync(`${symLog}.1`), false)
      assert.equal(readFileSync(victim, 'utf8'), 'V'.repeat(2000))

      // 5) Symlink-safety: backup slot .1 is a symlink -> refused, target untouched
      const realLog = join(dir, 'real.log')
      writeFileSync(realLog, 'R'.repeat(2000))
      symlinkSync(victim, `${realLog}.1`)
      execFileSync('bash', [helperPath, realLog, '1024', '3'])
      assert.equal(readFileSync(realLog, 'utf8'), 'R'.repeat(2000))
      assert.equal(readFileSync(victim, 'utf8'), 'V'.repeat(2000))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('install.sh --mode node --dry-run plans installing morehelm-node into <prefix>/bin', () => {
    if (process.platform === 'win32') return
    const shPath = resolve(REPO, 'scripts/install/install.sh')
    const fakeHome = mkdtempSync(join(tmpdir(), 'mh-dry-home-'))
    const prefix = join(fakeHome, 'prefix')
    try {
      const out = execFileSync(
        'bash',
        [shPath, '--mode', 'node', '--prefix', prefix, '--dry-run'],
        { encoding: 'utf8', env: { ...process.env, HOME: fakeHome, NO_COLOR: '1' } },
      )
      assert.ok(
        out.includes(`[dry-run] install node helper CLI at ${prefix}/bin/morehelm-node`),
        `expected dry-run plan for morehelm-node in:\n${out}`,
      )
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
