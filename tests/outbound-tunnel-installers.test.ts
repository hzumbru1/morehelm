import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const readRepo = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8')

describe('Outbound reverse-tunnel installers, service supervision, and asset serving', () => {
  it('launchd.plist.template uses SuccessfulExit=false so exit 0 on 4003 revocation stays stopped', () => {
    const plist = readRepo('scripts/install/launchd.plist.template')
    assert.doesNotMatch(plist, /<key>KeepAlive<\/key>\s*<true\s*\/>/)
    assert.match(
      plist,
      /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\s*\/>\s*<\/dict>/,
    )
  })

  it('hub INSTALL_ASSETS and route manifest expose /install/node-tunnel.mjs', () => {
    const appTs = readRepo('apps/server/src/app.ts')
    assert.match(appTs, /route:\s*'\/install\/node-tunnel\.mjs',\s*file:\s*'node-tunnel\.mjs'/)
    const manifest = readRepo('apps/server/test/registers/route-manifest.ts')
    assert.match(manifest, /'\/install\/node-tunnel\.mjs'/)
  })

  it('install.ps1 stays ASCII-only and supports -Transport, -DeviceId, -TunnelToken, CF Access headers, and zero-firewall tunnel mode', () => {
    const ps1 = readRepo('scripts/install/install.ps1')
    const stripped = ps1.startsWith('\uFEFF') ? ps1.slice(1) : ps1
    const nonAscii = [...stripped].filter((ch) => ch.charCodeAt(0) > 0x7f)
    assert.deepEqual(nonAscii, [], 'install.ps1 must stay strictly ASCII-only for PowerShell 5.1')

    assert.match(ps1, /\[ValidateSet\('auto',\s*'tunnel',\s*'direct'\)\][\s\S]{0,80}\$Transport\s*=\s*'auto'/)
    assert.match(ps1, /\[string\]\$DeviceId\s*=\s*''/)
    assert.match(ps1, /\[string\]\$TunnelToken\s*=\s*''/)
    assert.match(ps1, /CF_ACCESS_CLIENT_ID/)
    assert.match(ps1, /CF_ACCESS_CLIENT_SECRET/)
    assert.match(ps1, /tunnel\.key/)
    assert.match(ps1, /Join-Path\s+\$etcDir\s+'tunnel\.env'/)
    assert.match(ps1, /node-tunnel\.mjs/)
    assert.match(ps1, /transport\s*=\s*'tunnel'/)
  })

  it('windows-task.ps1 stays ASCII-only and co-supervises node-tunnel.mjs with clean exit-0 revocation handling', () => {
    const taskPs1 = readRepo('scripts/install/windows-task.ps1')
    const stripped = taskPs1.startsWith('\uFEFF') ? taskPs1.slice(1) : taskPs1
    const nonAscii = [...stripped].filter((ch) => ch.charCodeAt(0) > 0x7f)
    assert.deepEqual(nonAscii, [], 'windows-task.ps1 must stay strictly ASCII-only for PowerShell 5.1')

    assert.match(taskPs1, /node-tunnel\.mjs/)
    assert.match(taskPs1, /tunnel\.key/)
    assert.match(taskPs1, /etc\\tunnel\.env/)
    assert.match(taskPs1, /MOREHELM_TUNNEL_ENV_FILE/)
    assert.match(taskPs1, /MOREHELM_TUNNEL_KEY_FILE/)
    assert.match(taskPs1, /MOREHELM_OPEN_TERMINAL_KEY_FILE/)
    assert.match(taskPs1, /tunnel\.pid/)
  })

  it('install.sh passes bash -n, supports --transport/--device-id/--tunnel-token/CF Access, and executes dry-run without leaking secrets', () => {
    const shPath = resolve(REPO, 'scripts/install/install.sh')
    const sh = readRepo('scripts/install/install.sh')

    execFileSync('bash', ['-n', shPath], { stdio: 'pipe' })
    assert.match(sh, /--transport\)/)
    assert.match(sh, /--device-id\)/)
    assert.match(sh, /--tunnel-token\)/)
    assert.match(sh, /CF_ACCESS_CLIENT_ID/)
    assert.match(sh, /CF_ACCESS_CLIENT_SECRET/)
    assert.match(sh, /node-tunnel\.mjs/)
    assert.match(sh, /tunnel\.key/)
    assert.match(sh, /tunnel\.env/)

    if (process.platform !== 'win32') {
      const secret = 'super-secret-tunnel-token-do-not-print'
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
          '--tunnel-token',
          secret,
          '--dry-run',
        ],
        { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
      )
      assert.match(out, /transport.*tunnel|tunnel mode/i)
      assert.match(out, /127\.0\.0\.1/)
      assert.equal(out.includes(secret), false, 'dry-run output must NEVER print --tunnel-token')
    }
  })
})
