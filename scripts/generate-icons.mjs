#!/usr/bin/env node
/**
 * Draws every icon file from apps/web/public/favicon.svg with `tauri icon`.
 *
 * Usage:  node scripts/generate-icons.mjs
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const web = join(root, 'apps/web/public')
const desktop = join(root, 'apps/desktop/src-tauri/icons')
const tile = readFileSync(join(web, 'favicon.svg'), 'utf8')
// iOS and Android cut their own corners, and the wheel fits Android's safe zone.
const square = tile.replace(' rx="112"', '')
// The menu bar uses only the shape, cropped close to it.
const mark = tile
  .replace(/ {2}<rect[^>]*\/>\n/, '')
  .replaceAll('#efe3ff', '#000000')
  .replace('viewBox="0 0 512 512"', 'viewBox="68 68 376 376"')

const tmp = mkdtempSync(join(tmpdir(), 'morehelm-icons-'))
function draw(svg, sizes, targets) {
  writeFileSync(join(tmp, 'icon.svg'), svg)
  execFileSync(
    'npx',
    ['tauri', 'icon', join(tmp, 'icon.svg'), '--output', tmp, ...sizes.flatMap((size) => ['--png', String(size)])],
    { cwd: join(root, 'apps/desktop'), stdio: 'pipe' },
  )
  for (const [from, to] of targets) copyFileSync(join(tmp, from), to)
}

try {
  draw(tile, [], [
    ['icon.png', join(desktop, 'icon.png')],
    ['icon.ico', join(desktop, 'icon.ico')],
    ['icon.icns', join(desktop, 'icon.icns')],
  ])
  draw(tile, [192, 512], [
    ['192x192.png', join(web, 'icons/icon-192.png')],
    ['512x512.png', join(web, 'icons/icon-512.png')],
  ])
  draw(square, [180, 192, 512], [
    ['180x180.png', join(web, 'icons/apple-touch-icon-180.png')],
    ['192x192.png', join(web, 'icons/icon-192-maskable.png')],
    ['512x512.png', join(web, 'icons/icon-512-maskable.png')],
  ])
  draw(mark, [22, 44], [
    ['22x22.png', join(desktop, 'tray-icon.png')],
    ['44x44.png', join(desktop, 'tray-icon@2x.png')],
  ])
  copyFileSync(join(web, 'favicon.svg'), join(root, 'apps/desktop/src/icon.svg'))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
