import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const FEED_SCRIPT = join(ROOT, 'scripts/make-update-feed.mjs')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeArtifactPair(dir: string, filename: string, sig: string): void {
  mkdirSync(dir, { recursive: true })
  const art = join(dir, filename)
  const sigPath = `${art}.sig`
  writeFileSync(art, 'artifact-bytes')
  writeFileSync(sigPath, sig)
  // Guarantee .sig mtime >= artifact mtime even on coarse filesystems.
  const now = new Date(Date.now() + 2000)
  utimesSync(sigPath, now, now)
}

test('make-update-feed keys Linux AppImage as linux-<arch>-appimage and handles optional signed .deb', (t) => {
  const root = tempDir(t, 'morehelm-feed-linux-')
  const bundle = join(root, 'bundle')
  const out = join(root, 'out')

  writeArtifactPair(join(bundle, 'appimage'), 'MoreHelm_0.13.0_amd64.AppImage', 'sig-appimage\n')
  // Unsigned .deb (standard Tauri Linux build) must be skipped without failing,
  // and must NOT inherit linux-x86_64 from the AppImage.
  mkdirSync(join(bundle, 'deb'), { recursive: true })
  writeFileSync(join(bundle, 'deb', 'MoreHelm_0.13.0_amd64.deb'), 'deb-bytes')

  const res = spawnSync(
    process.execPath,
    [
      FEED_SCRIPT,
      '--base-url',
      'https://github.com/hzumbru1/morehelm/releases/download/v0.13.0',
      '--bundle-dir',
      bundle,
      '--out-dir',
      out,
      '--version',
      '0.13.0',
      '--notes',
      'MoreHelm v0.13.0',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr || res.stdout)
  const feed = JSON.parse(readFileSync(join(out, 'latest.json'), 'utf8'))
  assert.equal(feed.platforms['linux-x86_64'], undefined, 'AppImage must not claim generic linux-x86_64')
  assert.deepEqual(feed.platforms['linux-x86_64-appimage'], {
    signature: 'sig-appimage',
    url: 'https://github.com/hzumbru1/morehelm/releases/download/v0.13.0/MoreHelm_0.13.0_amd64.AppImage',
  })
  assert.equal(feed.platforms['linux-x86_64-deb'], undefined, 'unsigned .deb must not be published')

  // When a signed .deb.sig IS present, emit linux-x86_64-deb cleanly.
  const outSignedDeb = join(root, 'out-signed-deb')
  writeArtifactPair(join(bundle, 'deb'), 'MoreHelm_0.13.0_amd64.deb', 'sig-deb\n')
  const res2 = spawnSync(
    process.execPath,
    [
      FEED_SCRIPT,
      '--base-url',
      'https://github.com/hzumbru1/morehelm/releases/download/v0.13.0',
      '--bundle-dir',
      bundle,
      '--out-dir',
      outSignedDeb,
      '--version',
      '0.13.0',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res2.status, 0, res2.stderr || res2.stdout)
  const feed2 = JSON.parse(readFileSync(join(outSignedDeb, 'latest.json'), 'utf8'))
  assert.deepEqual(feed2.platforms['linux-x86_64-deb'], {
    signature: 'sig-deb',
    url: 'https://github.com/hzumbru1/morehelm/releases/download/v0.13.0/MoreHelm_0.13.0_amd64.deb',
  })
})

test('make-update-feed reports duplicate platform collisions cleanly without crashing on undefined .file', (t) => {
  const root = tempDir(t, 'morehelm-feed-dup-')
  const bundle = join(root, 'bundle')
  const out = join(root, 'out')

  writeArtifactPair(join(bundle, 'appimage'), 'MoreHelm_0.13.0_amd64.AppImage', 'sig-1\n')
  writeArtifactPair(join(bundle, 'appimage'), 'MoreHelm_0.13.0_x86_64.AppImage', 'sig-2\n')

  const res = spawnSync(
    process.execPath,
    [
      FEED_SCRIPT,
      '--base-url',
      'https://example.com/updates',
      '--bundle-dir',
      bundle,
      '--out-dir',
      out,
      '--version',
      '0.13.0',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 1)
  assert.doesNotMatch(res.stderr, /TypeError|ERR_INVALID_ARG_TYPE/)
  assert.match(res.stderr, /make-update-feed: two artifacts map to linux-x86_64-appimage:/)
  assert.match(res.stderr, /MoreHelm_0\.13\.0_amd64\.AppImage/)
  assert.match(res.stderr, /MoreHelm_0\.13\.0_x86_64\.AppImage/)
})

test('update.ps1 stops Open Terminal before uv tool install --force and watches claude-path.txt in Update-Agents', () => {
  const ps1 = read('scripts/update/update.ps1')

  // Must stay ASCII-only for PowerShell 5.1.
  const bytes = readFileSync(join(ROOT, 'scripts/update/update.ps1'))
  assert.deepEqual([...bytes].filter((b) => b > 0x7f), [], 'update.ps1 must stay ASCII-only')

  assert.match(ps1, /function Stop-MoreHelmOpenTerminal\b/, 'update.ps1 must define Stop-MoreHelmOpenTerminal')
  assert.match(ps1, /terminal\.stop/, 'Stop-MoreHelmOpenTerminal must signal run\\terminal.stop for graceful shutdown')
  assert.match(ps1, /terminal\.pid/, 'Stop-MoreHelmOpenTerminal must inspect run\\terminal.pid for orphaned child cleanup')

  // In Update-OpenTerminal, Stop-MoreHelmOpenTerminal must run BEFORE uv tool install --force.
  const updateOtStart = ps1.indexOf('function Update-OpenTerminal')
  const updateOtEnd = ps1.indexOf('function Update-Agents')
  assert.ok(updateOtStart > 0 && updateOtEnd > updateOtStart)
  const updateOtBody = ps1.slice(updateOtStart, updateOtEnd)
  const stopIdx = updateOtBody.indexOf('Stop-MoreHelmOpenTerminal')
  const uvInstallIdx = updateOtBody.indexOf("tool install --force")
  assert.ok(stopIdx > 0 && uvInstallIdx > 0, 'Update-OpenTerminal must stop Open Terminal and run uv tool install --force')
  assert.ok(stopIdx < uvInstallIdx, 'Stop-MoreHelmOpenTerminal must run BEFORE uv tool install --force on Windows')

  // Update-Agents must track both acp-agents.json AND claude-path.txt.
  const updateAgentsStart = ps1.indexOf('function Update-Agents')
  const updateAgentsEnd = ps1.indexOf('function Invoke-UpdateRollback')
  assert.ok(updateAgentsStart > 0 && updateAgentsEnd > updateAgentsStart)
  const updateAgentsBody = ps1.slice(updateAgentsStart, updateAgentsEnd)
  assert.match(updateAgentsBody, /claude-path\.txt/, 'Update-Agents must compare claude-path.txt in addition to acp-agents.json')
  assert.match(updateAgentsBody, /Stop-MoreHelmOpenTerminal/, 'Update-Agents must cleanly stop Open Terminal before restarting')
})

test('install.ps1 and install.sh upgrade mismatched open-terminal versions on re-run', () => {
  const installPs1 = read('scripts/install/install.ps1')
  const installSh = read('scripts/install/install.sh')

  // install.ps1 must stay ASCII-only (after optional UTF-8 BOM) and upgrade mismatched open-terminal versions after stopping the task.
  const rawPsBytes = readFileSync(join(ROOT, 'scripts/install/install.ps1'))
  const psBytes =
    rawPsBytes.length >= 3 && rawPsBytes[0] === 0xef && rawPsBytes[1] === 0xbb && rawPsBytes[2] === 0xbf
      ? rawPsBytes.subarray(3)
      : rawPsBytes
  assert.deepEqual([...psBytes].filter((b) => b > 0x7f), [], 'install.ps1 must remain ASCII-only (after optional UTF-8 BOM)')
  assert.match(
    installPs1,
    /open-terminal\\s\+v\?\(\[0-9\.\]\+\)/,
    'install.ps1 must parse the currently installed open-terminal version from uv tool list',
  )
  assert.match(
    installPs1,
    /Invoke-NativeCommand \$uv @\('tool', 'install', '--force', "open-terminal==\$OpenTerminalVersion"\)/,
    'install.ps1 must run uv tool install --force when the installed open-terminal version differs from the pin',
  )

  // install.sh must check installed open-terminal version and force-upgrade when mismatched.
  assert.match(
    installSh,
    /"\$UV_BIN" tool list[\s\S]*?open-terminal[\s\S]*?tool install --force "open-terminal==\$OPEN_TERMINAL_VERSION"/,
    'install.sh must upgrade open-terminal via uv tool install --force when installed version differs from OPEN_TERMINAL_VERSION',
  )

  // Syntax check install.sh with bash -n.
  const syntax = spawnSync('bash', ['-n', join(ROOT, 'scripts/install/install.sh')], { encoding: 'utf8' })
  assert.equal(syntax.status, 0, syntax.stderr)
})

test('DictationButton returns empty string when no MediaRecorder mimeType is supported and omits mimeType option', () => {
  const src = read('apps/web/src/components/DictationButton.tsx')
  assert.match(
    src,
    /function pickAudioMimeType\(\): string \{[\s\S]*?return ''\s*\}/,
    'pickAudioMimeType must return empty string rather than unsupported audio/webm fallback',
  )
  assert.match(
    src,
    /new MediaRecorder\(stream, \{ mimeType: preferredMimeType \}\)\s*:\s*new MediaRecorder\(stream\)/,
    'DictationButton must omit mimeType option when pickAudioMimeType returns empty string',
  )
})

test('Desktop Rust updater, quit-hold, speech probe cache, and tray Tailscale cache contracts', () => {
  const mainRs = read('apps/desktop/src-tauri/src/main.rs')
  const updaterRs = read('apps/desktop/src-tauri/src/updater.rs')
  const speechRs = read('apps/desktop/src-tauri/src/speech.rs')
  const localAgentRs = read('apps/desktop/src-tauri/src/local_agent.rs')

  assert.match(mainRs, /RESTART_EXIT_CODE/, 'main.rs must bypass Quit-Hold for Tauri RESTART_EXIT_CODE')
  assert.match(updaterRs, /confirm_planned_exit/, 'updater.rs must confirm planned exit before app.restart()')
  assert.match(
    updaterRs,
    /https:\/\/github\.com\/hzumbru1\/morehelm\/releases\/latest\/download\/latest\.json/,
    'updater.rs must check GitHub non-rate-limited static latest.json feed first',
  )
  assert.doesNotMatch(
    speechRs,
    /static CACHED: OnceLock<bool>/,
    'speech.rs must not permanently cache transient Windows cold-start false in OnceLock<bool>',
  )
  assert.match(
    localAgentRs,
    /should_query_tailscale_for_hub/,
    'local_agent.rs must skip Tailscale CLI probes for loopback hubs',
  )
  assert.match(
    localAgentRs,
    /TAILSCALE_IPV4_CACHE_TTL/,
    'local_agent.rs must cache Tailscale IPv4 lookups with a TTL instead of spawning every 15s',
  )
})
