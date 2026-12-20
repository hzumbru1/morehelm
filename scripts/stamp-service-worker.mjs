#!/usr/bin/env node
/**
 * Stamp the production service worker after Vite has built apps/web/dist.
 *
 * Vite copies public/sw.js verbatim, including its placeholders. This script
 * discovers the hashed entry/preload JS and CSS in dist/index.html, verifies
 * every required precache file exists, and writes a self-contained dist/sw.js.
 * The cache version combines the root package version with a content digest,
 * so rebuilding changed assets produces a new cache even without a version
 * bump. No package dependencies or network access are needed.
 */

import { createHash } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..')

export const BUILD_VERSION_PLACEHOLDER = '__OVERSEEKER_BUILD_VERSION__'
export const CORE_ASSETS_PLACEHOLDER = '__OVERSEEKER_CORE_ASSETS__'
export const OPTIONAL_ASSETS_PLACEHOLDER = '__OVERSEEKER_OPTIONAL_ASSETS__'

const LOCAL_ORIGIN = 'https://overseeker-build.invalid'
const OFFLINE_URL = '/offline.html'

// These files are useful offline but an unavailable icon/manifest must not
// prevent an otherwise complete HTML + JS + CSS installation.
const OPTIONAL_ASSETS = [
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-192-maskable.png',
  '/icons/icon-512-maskable.png',
  '/icons/apple-touch-icon-180.png',
]

/** Read one HTML attribute without bringing a parser dependency into the build. */
function attribute(tag, name) {
  const match = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  ).exec(tag)
  return match?.[1] ?? match?.[2] ?? match?.[3]
}

function localAssetUrl(reference, tag) {
  let url
  try {
    url = new URL(reference, LOCAL_ORIGIN)
  } catch {
    throw new Error(`Invalid asset URL ${JSON.stringify(reference)} in ${tag}`)
  }
  if (url.origin !== LOCAL_ORIGIN) {
    throw new Error(
      `Precached script/style ${JSON.stringify(reference)} must be same-origin; ` +
        'external core assets make an offline install non-deterministic',
    )
  }
  return `${url.pathname}${url.search}`
}

/**
 * Extract the JS/CSS entry graph explicitly referenced by Vite's HTML.
 * modulepreload and script/style preload links are included as well as normal
 * script and stylesheet tags. Returns stable, de-duplicated root-relative URLs.
 */
export function referencedAssets(indexHtml) {
  const assets = []
  const seen = new Set()
  const add = (reference, tag) => {
    if (!reference) return
    const url = localAssetUrl(reference, tag)
    if (!seen.has(url)) {
      seen.add(url)
      assets.push(url)
    }
  }

  for (const match of indexHtml.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const tag = match[0]
    if (/^<script\b/i.test(tag)) {
      add(attribute(tag, 'src'), tag)
      continue
    }

    const rel = (attribute(tag, 'rel') || '').toLowerCase().split(/\s+/)
    const as = (attribute(tag, 'as') || '').toLowerCase()
    if (
      rel.includes('stylesheet') ||
      rel.includes('modulepreload') ||
      (rel.includes('preload') && (as === 'script' || as === 'style'))
    ) {
      add(attribute(tag, 'href'), tag)
    }
  }

  if (assets.length === 0) {
    throw new Error('No referenced JS/CSS assets found in the built index.html; refusing to stamp sw.js')
  }
  return assets
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** Map a precache URL to a file while keeping path traversal inside distDir. */
function assetFilePath(distDir, asset) {
  const url = new URL(asset, LOCAL_ORIGIN)
  let pathname
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    throw new Error(`Invalid percent-encoding in precache URL ${JSON.stringify(asset)}`)
  }
  if (pathname.includes('\0')) throw new Error(`NUL byte in precache URL ${JSON.stringify(asset)}`)

  const distRoot = resolve(distDir)
  const filePath = resolve(distRoot, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''))
  if (filePath !== distRoot && !filePath.startsWith(`${distRoot}${sep}`)) {
    throw new Error(`Precache URL escapes dist: ${JSON.stringify(asset)}`)
  }
  return filePath
}

function replacePlaceholder(source, placeholder, replacement) {
  // Quoted placeholders keep the source template syntactically valid. Replace
  // the quotes too, so JSON escaping protects the generated JavaScript.
  const token = `'${placeholder}'`
  const first = source.indexOf(token)
  if (first === -1) throw new Error(`Service worker template is missing ${placeholder}`)
  if (source.indexOf(token, first + token.length) !== -1) {
    throw new Error(`Service worker template contains ${placeholder} more than once`)
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + token.length)}`
}

function assetList(assets) {
  return assets.map((asset) => JSON.stringify(asset)).join(',\n  ')
}

/**
 * Stamp one dist directory. Options exist so the deterministic test can use a
 * temporary Vite-like fixture; the production build uses the defaults.
 */
export async function stampServiceWorker({
  distDir = join(REPO_ROOT, 'apps/web/dist'),
  packageJsonPath = join(REPO_ROOT, 'package.json'),
  templatePath = join(REPO_ROOT, 'apps/web/public/sw.js'),
} = {}) {
  const [indexHtml, packageSource, template] = await Promise.all([
    readFile(join(distDir, 'index.html'), 'utf8'),
    readFile(packageJsonPath, 'utf8'),
    readFile(templatePath, 'utf8'),
  ])
  const packageJson = JSON.parse(packageSource)
  if (typeof packageJson.version !== 'string' || packageJson.version.length === 0) {
    throw new Error(`No package version found in ${packageJsonPath}`)
  }

  const assets = referencedAssets(indexHtml)
  const coreAssets = ['/', '/index.html', OFFLINE_URL, ...assets]
  const optionalAssets = []
  for (const asset of OPTIONAL_ASSETS) {
    if (await isFile(assetFilePath(distDir, asset))) optionalAssets.push(asset)
  }

  const digest = createHash('sha256')
  digest.update('overseeker-service-worker-build-v1\0')
  digest.update(packageJson.version)
  digest.update('\0template\0')
  digest.update(template)
  for (const asset of [...coreAssets, ...optionalAssets]) {
    const filePath = assetFilePath(distDir, asset)
    // Reading every core file both validates it before installation and makes
    // same-URL content changes visible in the cache version.
    const contents = await readFile(filePath)
    digest.update(`\0asset\0${asset}\0${relative(distDir, filePath)}\0`)
    digest.update(contents)
  }

  const safePackageVersion = packageJson.version.replace(/[^A-Za-z0-9._-]/g, '-')
  const version = `overseeker-${safePackageVersion}-${digest.digest('hex').slice(0, 16)}`
  let output = replacePlaceholder(template, BUILD_VERSION_PLACEHOLDER, JSON.stringify(version))
  output = replacePlaceholder(output, CORE_ASSETS_PLACEHOLDER, assetList(coreAssets))
  output = replacePlaceholder(output, OPTIONAL_ASSETS_PLACEHOLDER, assetList(optionalAssets))

  const outputPath = join(distDir, 'sw.js')
  await writeFile(outputPath, output, 'utf8')
  return { version, coreAssets, optionalAssets, outputPath }
}

async function main() {
  try {
    const result = await stampServiceWorker()
    console.log(
      `Stamped ${relative(REPO_ROOT, result.outputPath)} as ${result.version} ` +
        `(${result.coreAssets.length} core, ${result.optionalAssets.length} optional files)`,
    )
  } catch (error) {
    console.error(`Service worker stamping failed: ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main()
}
