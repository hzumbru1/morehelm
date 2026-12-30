import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ANDROID_WORKFLOW = join(REPO_ROOT, '.github/workflows/android.yml')

test('android.yml computes APK SHA-256 checksums and attaches .apk + .apk.sha256 to tag GitHub Releases safely', () => {
  const src = readFileSync(ANDROID_WORKFLOW, 'utf8')

  // Top-level permissions must remain read-only so build & PR runs never hold contents: write.
  assert.match(src, /^permissions:\s*\n\s+contents:\s*read\b/m)

  // Every `uses:` action must be pinned to a full 40-hex commit SHA (no floating tags).
  const usesLines = [...src.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1])
  assert.ok(usesLines.length >= 6, `expected >= 6 pinned actions, found ${usesLines.length}`)
  for (const ref of usesLines) {
    assert.match(ref, /@[0-9a-f]{40}$/, `action must be pinned by 40-hex SHA: ${ref}`)
  }

  // Build job computes SHA-256 checksum and uploads both .apk and .apk.sha256.
  assert.match(src, /sha256sum "\$apk" > "\$\{apk\}\.sha256"/)
  assert.match(src, /apk\/\*\.apk\.sha256/)

  // Dedicated tag-only release attachment job with minimal contents: write permission.
  const releaseIdx = src.indexOf('\n  attach-release:')
  assert.ok(releaseIdx > 0, 'expected attach-release job in android.yml')
  const buildSection = src.slice(0, releaseIdx)
  const releaseSection = src.slice(releaseIdx)

  assert.doesNotMatch(buildSection, /contents:\s*write/, 'apk build job must not have contents: write')
  assert.match(releaseSection, /if:\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/)
  assert.match(releaseSection, /needs:\s*(?:\[apk\]|\n\s+-\s+apk)/)
  assert.match(releaseSection, /timeout-minutes:\s*50\b/)
  assert.match(releaseSection, /permissions:\s*\n\s+contents:\s*write\b/)
  assert.match(releaseSection, /actions\/download-artifact@[0-9a-f]{40}/)
  assert.match(releaseSection, /sha256sum -c/)
  assert.match(releaseSection, /seq 1 150/)
  assert.match(releaseSection, /gh release view "\$TAG" --repo "\$GITHUB_REPOSITORY"/)
  assert.match(releaseSection, /gh release upload "\$TAG"[\s\S]*--repo "\$GITHUB_REPOSITORY"[\s\S]*--clobber/)
  assert.match(releaseSection, /gh release create "\$TAG"[\s\S]*--repo "\$GITHUB_REPOSITORY"[\s\S]*\|\|\s*gh release upload "\$TAG"/)
  assert.match(releaseSection, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/)

  // Prevent GitHub Actions script injection: never interpolate ${{ github.ref_name }} directly inside run:.
  const runBlocks = [...src.matchAll(/^\s*run:\s*\|[\s\S]*?(?=\n\s{4,6}(?:- name:|\w+:)|\n  \w+:|$)/gm)]
  for (const [block] of runBlocks) {
    assert.doesNotMatch(
      block,
      /\$\{\{\s*github\.(?:ref|ref_name|head_ref|event\.)/,
      'avoid direct ${{ github.* }} interpolation inside run: shell scripts',
    )
  }
})
