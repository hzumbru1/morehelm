import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const readRepo = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

describe('Outbound reverse-tunnel installers, service supervision, and asset serving', () => {
  it('launchd.plist.template uses KeepAlive=true and systemd.service.template uses Restart=always', () => {
    const plist = readRepo('scripts/install/launchd.plist.template')
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\s*\/>/)
    const unit = readRepo('scripts/install/systemd.service.template')
    assert.match(unit, /^Restart=always$/m)
  })

  it('hub INSTALL_ASSETS and route manifest expose /install/node-tunnel.mjs', () => {
    const appTs = readRepo('apps/server/src/app.ts')
    assert.match(appTs, /route:\s*'\/install\/node-tunnel\.mjs',\s*file:\s*'node-tunnel\.mjs'/)
    const manifest = readRepo('apps/server/test/registers/route-manifest.ts')
    assert.match(manifest, /'\/install\/node-tunnel\.mjs'/)
  })

  it('install.ps1 stays ASCII-only, validates node-tunnel.mjs download, supports sandboxed tunnel supervision, env token, and omits morehelm-pair in tunnel mode', () => {
    const ps1 = readRepo('scripts/install/install.ps1')
    const stripped = ps1.startsWith('\uFEFF') ? ps1.slice(1) : ps1
    const nonAscii = [...stripped].filter((ch) => ch.charCodeAt(0) > 0x7f)
    assert.deepEqual(nonAscii, [], 'install.ps1 must stay strictly ASCII-only for PowerShell 5.1')

    assert.match(ps1, /\[ValidateSet\('auto',\s*'tunnel',\s*'direct'\)\][\s\S]{0,80}\$Transport\s*=\s*'auto'/)
    assert.match(ps1, /\[string\]\$DeviceId\s*=\s*''/)
    assert.match(ps1, /\[string\]\$TunnelToken\s*=\s*''/)
    assert.match(ps1, /MOREHELM_TUNNEL_TOKEN/)
    assert.match(ps1, /CF_ACCESS_CLIENT_ID/)
    assert.match(ps1, /CF_ACCESS_CLIENT_SECRET/)
    assert.match(ps1, /tunnel\.key/)
    assert.match(ps1, /Join-Path\s+\$etcDir\s+'tunnel\.env'/)
    assert.match(ps1, /node-tunnel\.mjs/)
    assert.match(ps1, /transport\s*=\s*'tunnel'/)
    // Review #12: validate downloaded /install/node-tunnel.mjs content before writing.
    assert.match(ps1, /createNodeTunnelClient/)
    // Review #1: Write-SandboxedTerminalLauncher must co-supervise node-tunnel.mjs on Windows.
    const sbStart = ps1.indexOf('function Write-SandboxedTerminalLauncher')
    const sbEnd = ps1.indexOf('# Main', sbStart)
    assert.ok(sbStart > 0 && sbEnd > sbStart)
    const sbLauncherFn = ps1.slice(sbStart, sbEnd)
    assert.match(sbLauncherFn, /node-tunnel\.mjs/, 'Write-SandboxedTerminalLauncher must supervise node-tunnel.mjs')
    assert.match(sbLauncherFn, /MOREHELM_TUNNEL_ENV_FILE/)
    // Review #5: tunnel node must not print morehelm-pair: containing local API key.
    assert.match(ps1, /if\s*\(-not\s*\$isTunnelNode\)[\s\S]{0,600}morehelm-pair:/)
  })

  it('windows-task.ps1 stays ASCII-only, starts tunnel inside try/finally, and reschedules restart on failed spawn', () => {
    const taskPs1 = readRepo('scripts/install/windows-task.ps1')
    const stripped = taskPs1.startsWith('\uFEFF') ? taskPs1.slice(1) : taskPs1
    const nonAscii = [...stripped].filter((ch) => ch.charCodeAt(0) > 0x7f)
    assert.deepEqual(nonAscii, [], 'windows-task.ps1 must stay strictly ASCII-only for PowerShell 5.1')

    assert.match(taskPs1, /node-tunnel\.mjs/)
    assert.match(taskPs1, /tunnel\.key/)
    assert.match(taskPs1, /etc\\tunnel\.env/)
    assert.match(taskPs1, /MOREHELM_TUNNEL_ENV_FILE/)
    assert.match(taskPs1, /MOREHELM_TUNNEL_KEY_FILE/)
    assert.match(taskPs1, /MOREHELM_TUNNEL_REVOKED_FILE/)
    assert.match(taskPs1, /tunnel\.revoked/)
    assert.match(taskPs1, /MOREHELM_OPEN_TERMINAL_KEY_FILE/)
    assert.match(taskPs1, /tunnel\.pid/)
    // Review #10: Start-TunnelSupervisorChild must execute inside try { ... } so failures never orphan open-terminal.
    const invokeStart = taskPs1.indexOf('function Start-LoggedProcess')
    assert.ok(invokeStart > 0)
    const invokeBody = taskPs1.slice(invokeStart, invokeStart + 3500)
    assert.match(
      invokeBody,
      /try\s*\{\r?\n\s*Set-Content -LiteralPath \$PidPath[\s\S]{0,400}Start-TunnelSupervisorChild/,
      'Start-TunnelSupervisorChild must run inside Start-LoggedProcess try/finally',
    )
    // Review #10: failed restart attempt must reschedule NextRestartAt instead of stopping retries.
    const stepStart = taskPs1.indexOf('function Step-TunnelSupervisorState')
    const stepBody = taskPs1.slice(stepStart, stepStart + 2400)
    assert.match(stepBody, /if\s*\(\$restarted\)[\s\S]{0,400}else\s*\{[\s\S]{0,300}NextRestartAt/)
  })

  it('install.sh passes bash -n, covers all sandbox modes with run_with_optional_tunnel, handles auto/http safely, and suppresses morehelm-pair in tunnel mode', () => {
    const shPath = resolve(REPO, 'scripts/install/install.sh')
    const sh = readRepo('scripts/install/install.sh')

    execFileSync('bash', ['-n', shPath], { stdio: 'pipe' })
    assert.match(sh, /--transport\)/)
    assert.match(sh, /--device-id\)/)
    assert.match(sh, /MOREHELM_TUNNEL_TOKEN/)
    assert.match(sh, /CF_ACCESS_CLIENT_ID/)
    assert.match(sh, /CF_ACCESS_CLIENT_SECRET/)
    assert.match(sh, /node-tunnel\.mjs/)
    assert.match(sh, /tunnel\.key/)
    assert.match(sh, /tunnel\.env/)
    // Review #1: shared helper wraps none, container, seatbelt, and bwrap modes.
    assert.match(sh, /run_with_optional_tunnel\(\)/)
    assert.match(sh, /run_with_optional_tunnel "\$OT_BIN"/)
    assert.match(sh, /run_with_optional_tunnel "\$CONTAINER_BIN"/)
    assert.match(sh, /run_with_optional_tunnel \/usr\/bin\/sandbox-exec/)
    assert.match(sh, /run_with_optional_tunnel "\$BWRAP_BIN"/)
    // Review #15: emit_cf_access_curl_config strips CR/LF before writing curl -K directives.
    const emitStart = sh.indexOf('emit_cf_access_curl_config()')
    const emitBody = sh.slice(emitStart, emitStart + 600)
    assert.match(emitBody, /tr -d '\\r\\n'/)

    if (process.platform !== 'win32') {
      const secret = 'super-secret-tunnel-token-do-not-print'
      // Works via MOREHELM_TUNNEL_TOKEN env var (never requiring argv!)
      const out = execFileSync(
        'bash',
        [
          shPath,
          '--mode',
          'node',
          '--hub',
          'https://hub.example.com',
          '--transport',
          'tunnel',
          '--device-id',
          'dev-test-123456',
          '--dry-run',
        ],
        { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', MOREHELM_TUNNEL_TOKEN: secret } },
      )
      assert.match(out, /transport.*tunnel|tunnel mode/i)
      assert.match(out, /127\.0\.0\.1/)
      assert.equal(out.includes(secret), false, 'dry-run output must NEVER print tunnel token')
      // Review #5: tunnel summary never outputs morehelm-pair:
      assert.equal(out.includes('morehelm-pair:'), false, 'tunnel mode must not print morehelm-pair:')

      // Review #4: --transport auto with plain http:// LAN hub must NOT pick tunnel (stays direct).
      const autoLanOut = execFileSync(
        'bash',
        [
          shPath,
          '--mode',
          'node',
          '--hub',
          'http://192.168.1.50:8787',
          '--transport',
          'auto',
          '--dry-run',
        ],
        { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', PATH: '/usr/bin:/bin' } },
      )
      assert.doesNotMatch(autoLanOut, /transport = tunnel|outbound tunnel client/i)

      // Review #4: explicit --transport tunnel with plain http:// LAN hub must fail fast.
      assert.throws(() => {
        execFileSync(
          'bash',
          [
            shPath,
            '--mode',
            'node',
            '--hub',
            'http://192.168.1.50:8787',
            '--transport',
            'tunnel',
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, NO_COLOR: '1' } },
        )
      })
    }
  })

  it('installers refuse the tunnel token as a command-line argument', () => {
    // argv is readable by other processes on the computer; MOREHELM_TUNNEL_TOKEN is not.
    const ps1 = readRepo('scripts/install/install.ps1')
    assert.match(ps1, /if \(-not \[string\]::IsNullOrWhiteSpace\(\$TunnelToken\)\) \{\s*throw '-TunnelToken is not accepted/)

    if (process.platform === 'win32') return
    const secret = 'argv-tunnel-token-do-not-print'
    for (const flag of [['--tunnel-token', secret], [`--tunnel-token=${secret}`]]) {
      const res = spawnSync(
        'bash',
        [
          resolve(REPO, 'scripts/install/install.sh'),
          '--mode', 'node', '--hub', 'https://hub.example.com',
          '--transport', 'tunnel', '--device-id', 'dev-test-123456', '--dry-run',
          ...flag,
        ],
        { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
      )
      const out = `${res.stdout}${res.stderr}`
      assert.notEqual(res.status, 0, `${flag[0]} must be refused`)
      assert.match(out, /MOREHELM_TUNNEL_TOKEN/)
      assert.equal(out.includes(secret), false, 'the refusal must not echo the token')
    }
  })

  it('generated Unix morehelm-terminal tunnel supervisor survives non-zero exit under set -e and kills node grandchild on SIGTERM', async () => {
    if (process.platform === 'win32') return
    const sh = readRepo('scripts/install/install.sh')
    const startMarker = "cat <<'LAUNCHER_BODY'\n"
    const endMarker = '\nLAUNCHER_BODY\n'
    const startIdx = sh.indexOf(startMarker)
    const endIdx = sh.indexOf(endMarker, startIdx)
    assert.ok(startIdx > 0 && endIdx > startIdx, 'must locate LAUNCHER_BODY in install.sh')
    const body = sh.slice(startIdx + startMarker.length, endIdx)

    const dir = mkdtempSync(join(tmpdir(), 'mh-sup-test-'))
    try {
      mkdirSync(join(dir, 'etc'), { recursive: true })
      mkdirSync(join(dir, 'bin'), { recursive: true })
      mkdirSync(join(dir, 'node', 'bin'), { recursive: true })

      writeFileSync(join(dir, 'etc', 'open-terminal.env'), 'OPEN_TERMINAL_API_KEY=local-test-key\nMOREHELM_SANDBOX_MODE=none\n')
      writeFileSync(join(dir, 'tunnel.key'), 'fake-tunnel-key\n')
      writeFileSync(join(dir, 'etc', 'tunnel.env'), 'MOREHELM_HUB_URL=https://hub.example.com\nMOREHELM_DEVICE_ID=dev1\n')
      writeFileSync(join(dir, 'bin', 'node-tunnel.mjs'), '// stub\n')

      const otPidFile = join(dir, 'ot.pid')
      const nodeRunsFile = join(dir, 'node.runs')
      const nodePidFile = join(dir, 'node.pid')

      const otBin = join(dir, 'bin', 'open-terminal')
      writeFileSync(
        otBin,
        `#!/usr/bin/env bash\necho $$ > "${otPidFile}"\nexec sleep 30\n`,
      )
      chmodSync(otBin, 0o755)

      // Stub node: exit 1 on first invocation (proves set -e doesn't abort loop),
      // then record PID and stay alive on second invocation (proves SIGTERM cleans grandchild).
      const nodeBin = join(dir, 'node', 'bin', 'node')
      writeFileSync(
        nodeBin,
        `#!/usr/bin/env bash\ncount=0\nif [ -f "${nodeRunsFile}" ]; then count="$(cat "${nodeRunsFile}")"; fi\ncount=$((count + 1))\necho "$count" > "${nodeRunsFile}"\nif [ "$count" -eq 1 ]; then exit 1; fi\necho $$ > "${nodePidFile}"\nexec sleep 30\n`,
      )
      chmodSync(nodeBin, 0o755)

      const launcherPath = join(dir, 'morehelm-terminal')
      const launcherScript = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `ENV_FILE='${join(dir, 'etc', 'open-terminal.env')}'`,
        `OT_BIN='${otBin}'`,
        `OT_PREFIX='${dir}'`,
        `NODE_BIN_DIR='${join(dir, 'node', 'bin')}'`,
        `OPENCODE_BIN_DIR='${join(dir, 'bin')}'`,
        `UV_BIN_DIR='${join(dir, 'bin')}'`,
        body,
      ].join('\n')
      writeFileSync(launcherPath, launcherScript)
      chmodSync(launcherPath, 0o755)

      const child = spawn('bash', [launcherPath], { stdio: 'pipe' })
      try {
        // Wait for run 2 (proving retry survived run 1's exit 1 under set -e; initial backoff is 2s).
        const deadline = Date.now() + 8000
        let nodePid = 0
        while (Date.now() < deadline) {
          try {
            const raw = readFileSync(nodePidFile, 'utf8').trim()
            if (raw) {
              nodePid = Number(raw)
              break
            }
          } catch { /* waiting */ }
          await new Promise((r) => setTimeout(r, 150))
        }
        assert.ok(nodePid > 0, 'tunnel supervisor must retry after non-zero exit under set -e')
        assert.equal(readFileSync(nodeRunsFile, 'utf8').trim(), '2')
        const otPid = Number(readFileSync(otPidFile, 'utf8').trim())
        assert.ok(otPid > 0)

        // Terminate launcher and verify BOTH open-terminal AND node grandchild die promptly.
        child.kill('SIGTERM')
        await new Promise<void>((resolveExit) => {
          child.once('exit', () => resolveExit())
          setTimeout(resolveExit, 3000)
        })
        await new Promise((r) => setTimeout(r, 250))

        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        }
        assert.equal(isAlive(nodePid), false, `node grandchild PID ${nodePid} must not leak after SIGTERM`)
        assert.equal(isAlive(otPid), false, `open-terminal PID ${otPid} must not leak after SIGTERM`)
      } finally {
        try { child.kill('SIGKILL') } catch { /* already exited */ }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('install.ps1 uses -ErrorAction Stop on Register-ScheduledTask and elevates via RunAs on Access Denied', () => {
    const ps1 = readRepo('scripts/install/install.ps1')
    const idx = ps1.indexOf('Register-ScheduledTask -TaskName $TaskName')
    assert.ok(idx > 0, 'Register-ScheduledTask block must exist')
    const block = ps1.slice(idx, idx + 3500)
    assert.match(block, /-ErrorAction Stop/, 'Register-ScheduledTask must use -ErrorAction Stop so CIM Access Denied enters catch')
    assert.match(block, /-Verb RunAs/, 'catch block must attempt UAC elevation via -Verb RunAs when not elevated')
    assert.match(block, /Install-StartupFallback/, 'must still fall back to per-user Startup folder if elevation is declined')
  })
})
