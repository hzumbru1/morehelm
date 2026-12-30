#!/usr/bin/env node
/**
 * Build a Tauri v2 updater feed (`latest.json` + signed artifacts) from the
 * desktop bundler output, ready to publish on the hub's update feed.
 *
 *   node scripts/make-update-feed.mjs \
 *     --base-url https://hub.example.ts.net:8787/updates \
 *     [--bundle-dir apps/desktop/src-tauri/target/release/bundle] \
 *     [--out-dir updates] [--notes "What changed"] [--version 0.2.1] \
 *     [--arch aarch64]  # default: the host arch; the bundler does not put
 *                       # the arch in artifact file names
 *
 * What it does:
 *   - scans the bundler output for signed updater artifacts and reads each
 *     `.sig` file (the minisign signature the desktop app verifies against
 *     the public key in `tauri.conf.json`),
 *   - writes `latest.json` in the Tauri static-JSON format (`version`,
 *     `notes`, `pub_date`, `platforms: { "<os>-<arch>": { signature, url } }`),
 *   - copies each artifact + `.sig` into the output dir, flat.
 *
 * Artifact mapping (Tauri v2, `createUpdaterArtifacts: true`). The bundler
 * names updater artifacts without version or arch
 * (`MoreHelm.app.tar.gz`, `MoreHelm-setup.exe`, `MoreHelm.AppImage`),
 * so the arch comes from `--arch` (default: the machine the script runs on)
 * unless the file name carries one (`MoreHelm_0.2.0_x64-setup.exe`):
 *   macOS   `bundle/macos/*.app.tar.gz` (+ `.sig`)        -> darwin-<arch>
 *   Windows `bundle/nsis/*-setup.exe` (+ `.sig`)          -> windows-<arch>
 *           `bundle/msi/*.msi` (+ `.sig`)                 -> windows-<arch>-msi
 *   Linux   `bundle/appimage/*.AppImage` (+ `.sig`)       -> linux-<arch>
 * `.dmg` / `.deb` are installers, not updater artifacts, and are not copied.
 *
 * An artifact without a matching `.sig` is an error: unsigned artifacts
 * must never be published, because the desktop app refuses to install them
 * and a half-published feed would strand users on a failed check.
 *
 * Publish by pointing the hub at the output dir (`MOREHELM_UPDATES_DIR`,
 * see `docs/desktop-shell.md` and `docs/docker.md`), then restart/recreate
 * the hub so it picks the directory up. The `--base-url` must be the public
 * URL under which the hub serves that directory (`<hub origin>/updates`).
 *
 * Run from the repo root (`overseer/` — the directory holding this script's
 * parent `scripts/`). All paths may be absolute or relative to the cwd.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP_PKG = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/desktop/package.json'), 'utf8'))

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} needs a value`)
    args[key] = value
    i += 1
  }
  return args
}

/** `x64`/`amd64` in bundler file names both mean the updater arch `x86_64`. */
function normalizeArch(raw) {
  if (raw === 'x64' || raw === 'amd64') return 'x86_64'
  if (raw === 'aarch64' || raw === 'arm64') return 'aarch64'
  if (raw === 'x86_64') return 'x86_64'
  return null
}

/** Host arch in updater terms (`arm64` → `aarch64`, `x64` → `x86_64`). */
function hostArch() {
  return normalizeArch(process.arch) ?? process.arch
}

function fail(message) {
  console.error(`make-update-feed: ${message}`)
  process.exit(1)
}

/**
 * One discovered artifact: its platform key in `latest.json`, the artifact
 * file, and the `.sig` file whose content becomes the `signature` field.
 *
 * The arch is taken from the file name when it carries one, else from
 * `defaultArch` (the `--arch` flag, defaulting to the host arch).
 */
function discover(bundleDir, defaultArch) {
  const found = []
  const scan = (subDir, pattern, platformKey, options = {}) => {
    const dir = join(bundleDir, subDir)
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const match = name.match(pattern)
      if (!match) continue
      const artifact = join(dir, name)
      if (options.optionalSig && !existsSync(`${artifact}.sig`)) {
        continue
      }
      const arch = (match[1] ? normalizeArch(match[1]) : null) ?? defaultArch
      if (arch === null) {
        console.error(`make-update-feed: skipping ${name}: unknown arch in file name`)
        continue
      }
      found.push({ platform: platformKey(arch), artifact })
    }
  }
  // Tauri 2.13 names (no version/arch): MoreHelm.app.tar.gz,
  // MoreHelm-setup.exe, MoreHelm.msi, MoreHelm.AppImage. Older or
  // versioned names (MoreHelm_0.2.0_x64-setup.exe) still match, and the
  // arch in the name wins over --arch. Key Linux AppImage explicitly as
  // `linux-<arch>-appimage` so `.deb` installs never falsely download an
  // AppImage via the generic `linux-<arch>` fallback key.
  const archGroup = '(x86_64|aarch64|amd64|arm64|x64)'
  scan('macos', new RegExp(`^(?:MoreHelm_.*_${archGroup}|MoreHelm)\\.app\\.tar\\.gz$`), (arch) => `darwin-${arch}`)
  scan('nsis', new RegExp(`^(?:MoreHelm_.*_${archGroup}-|MoreHelm-)setup\\.exe$`), (arch) => `windows-${arch}`)
  scan('msi', new RegExp(`^(?:MoreHelm_.*_${archGroup}(?:_[a-zA-Z0-9-]+)?|MoreHelm)\\.msi$`), (arch) => `windows-${arch}-msi`)
  scan('appimage', new RegExp(`^(?:MoreHelm_.*_${archGroup}|MoreHelm)\\.AppImage$`), (arch) => `linux-${arch}-appimage`)
  scan('deb', new RegExp(`^(?:MoreHelm_.*_${archGroup}|MoreHelm)\\.deb$`), (arch) => `linux-${arch}-deb`, { optionalSig: true })
  return found
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseUrl = (args['base-url'] ?? '').replace(/\/+$/, '')
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
    fail('--base-url <http(s)://hub-origin/updates> is required')
  }
  const bundleDir = resolve(args['bundle-dir'] ?? join(REPO_ROOT, 'apps/desktop/src-tauri/target/release/bundle'))
  const outDir = resolve(args['out-dir'] ?? join(REPO_ROOT, 'updates'))
  const version = args.version ?? DESKTOP_PKG.version
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`--version must be semver x.y.z, got ${version}`)
  const notes = args.notes ?? ''
  const defaultArch = normalizeArch(args.arch ?? '') ?? hostArch()

  const artifacts = discover(bundleDir, defaultArch)
  if (artifacts.length === 0) {
    fail(`no signed updater artifacts found under ${bundleDir} (run a signed desktop build first)`)
  }

  const platforms = {}
  mkdirSync(outDir, { recursive: true })
  for (const { platform, artifact } of artifacts) {
    const sigPath = `${artifact}.sig`
    if (!existsSync(sigPath)) {
      fail(`${basename(artifact)} has no ${basename(sigPath)} — build with TAURI_SIGNING_PRIVATE_KEY set`)
    }
    if (platforms[platform] !== undefined) {
      const existingName = basename(new URL(platforms[platform].url).pathname)
      fail(`two artifacts map to ${platform}: ${existingName} and ${basename(artifact)}`)
    }
    // A later unsigned (or differently-keyed) build can regenerate the
    // artifact while leaving an older .sig behind; pairing them would
    // publish a feed whose signature does not verify. The bundler always
    // writes the .sig after its artifact, so an older .sig is stale.
    if (statSync(sigPath).mtimeMs < statSync(artifact).mtimeMs) {
      fail(basename(sigPath) + " is older than " + basename(artifact) + " - stale signature from an earlier build; re-run a signed build so the pair is regenerated together")
    }
    const name = basename(artifact)
    const signature = readFileSync(sigPath, 'utf8').trim()
    if (!signature) fail(`${basename(sigPath)} is empty`)
    copyFileSync(artifact, join(outDir, name))
    copyFileSync(sigPath, join(outDir, `${name}.sig`))
    platforms[platform] = { signature, url: `${baseUrl}/${name}` }
  }

  const feed = {
    version,
    notes,
    pub_date: new Date().toISOString(),
    platforms,
  }
  writeFileSync(join(outDir, 'latest.json'), `${JSON.stringify(feed, null, 2)}\n`)
  console.log(`make-update-feed: wrote ${join(outDir, 'latest.json')} (${version})`)
  for (const [platform, entry] of Object.entries(platforms)) {
    console.log(`  ${platform}: ${basename(new URL(entry.url).pathname)}`)
  }
}

main()
