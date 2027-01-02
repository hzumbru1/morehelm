import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UNINSTALL_SH = resolve(REPO_ROOT, 'scripts/install/uninstall.sh')
const UNINSTALL_PS1 = resolve(REPO_ROOT, 'scripts/install/uninstall.ps1')

test('uninstall.sh has valid bash syntax', () => {
  execFileSync('bash', ['-n', UNINSTALL_SH], { encoding: 'utf8' })
})

test('uninstall.sh dry-run handles node, app, all, --purge, and --include-hub safely', () => {
  const nodeOut = execFileSync('bash', [UNINSTALL_SH, '--scope', 'node', '--yes', '--dry-run'], {
    encoding: 'utf8',
  })
  assert.match(nodeOut, /Uninstalling MoreHelm Node service/)
  assert.match(nodeOut, /node-tunnel/)
  assert.match(nodeOut, /open-terminal/)
  assert.doesNotMatch(nodeOut, /\[dry-run\].*(dev\.morehelm\.server|morehelm-server\.service)/)
  assert.match(nodeOut, /Kept data directory/)

  const appOut = execFileSync('bash', [UNINSTALL_SH, '--scope', 'app', '--yes', '--dry-run'], {
    encoding: 'utf8',
  })
  assert.match(appOut, /Uninstalling MoreHelm Desktop app/)
  assert.doesNotMatch(appOut, /Uninstalling MoreHelm Node service/)

  const allPurgeOut = execFileSync(
    'bash',
    [UNINSTALL_SH, '--scope', 'all', '--include-hub', '--purge', '--yes', '--dry-run'],
    { encoding: 'utf8' },
  )
  assert.match(allPurgeOut, /Uninstalling MoreHelm Node service/)
  assert.match(allPurgeOut, /Uninstalling MoreHelm Desktop app/)
  assert.match(allPurgeOut, /dev\.morehelm\.server|morehelm-server\.service/)
  assert.match(allPurgeOut, /rm -rf .*\.morehelm/)
})

test('uninstall.sh rejects missing or invalid --scope in non-interactive mode and unsafe --purge paths', () => {
  assert.throws(() => execFileSync('bash', [UNINSTALL_SH, '--yes', '--dry-run'], { stdio: 'pipe' }))
  assert.throws(() => execFileSync('bash', [UNINSTALL_SH, '--scope', 'bogus', '--yes', '--dry-run'], { stdio: 'pipe' }))
  assert.throws(() =>
    execFileSync('bash', [UNINSTALL_SH, '--scope', 'node', '--purge', '--prefix', '/', '--yes', '--dry-run'], {
      stdio: 'pipe',
    }),
  )
})

test('uninstall.ps1 supports node/app/all scopes, UAC task cleanup fallback, Startup shims, and NSIS uninstaller lookup', () => {
  const ps1 = readFileSync(UNINSTALL_PS1, 'utf8')
  assert.match(ps1, /ValidateSet\('node', 'app', 'all'\)/)
  assert.match(ps1, /\[switch\]\$Purge/)
  assert.match(ps1, /\[switch\]\$IncludeHub/)
  assert.match(ps1, /\[switch\]\$DryRun/)
  assert.match(ps1, /MoreHelm Node Tunnel/)
  assert.match(ps1, /MoreHelm Open Terminal/)
  assert.match(ps1, /-Verb RunAs/)
  assert.match(ps1, /-EncodedCommand/)
  assert.doesNotMatch(ps1, /\$env:TEMP/, 'elevated cleanup must not write a mutable script to TEMP')
  assert.match(ps1, /MoreHelm Node Tunnel\.vbs/)
  assert.match(ps1, /UninstallString/)
  assert.match(ps1, /Refusing to purge unsafe prefix/)
})
