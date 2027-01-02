import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clampLineCount,
  dedupeSafeTurnFiles,
  isSafeRepoRelativePath,
  summarizeTurnDiff,
} from '../apps/web/src/turn-diff-review.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('isSafeRepoRelativePath accepts valid repo paths and blocks traversal, whitespace/control, pathspec magic, and .git', () => {
  assert.equal(isSafeRepoRelativePath('src/index.ts'), true)
  assert.equal(isSafeRepoRelativePath('apps/web/src/components/Chat.tsx'), true)
  assert.equal(isSafeRepoRelativePath(''), false)
  assert.equal(isSafeRepoRelativePath(' src/index.ts'), false)
  assert.equal(isSafeRepoRelativePath('\tsrc/index.ts'), false)
  assert.equal(isSafeRepoRelativePath('/etc/passwd'), false)
  assert.equal(isSafeRepoRelativePath('../secret.txt'), false)
  assert.equal(isSafeRepoRelativePath('a/../../b'), false)
  assert.equal(isSafeRepoRelativePath('C:\\Windows\\system32'), false)
  assert.equal(isSafeRepoRelativePath('-rf'), false)
  assert.equal(isSafeRepoRelativePath(':(top)src/a.ts'), false)
  assert.equal(isSafeRepoRelativePath('.git/config'), false)
  assert.equal(isSafeRepoRelativePath('foo\0bar'), false)
})

test('dedupeSafeTurnFiles and summarizeTurnDiff deduplicate paths, drop unsafe paths, and clamp non-finite counts', () => {
  const deduped = dedupeSafeTurnFiles([
    { path: 'src/a.ts', status: 'modified', added: 12, removed: 4 },
    { path: 'src/a.ts', status: 'modified', added: 99, removed: 99 },
    { path: '../escape.ts', status: 'added', added: 10, removed: 0 },
    { path: 'src/b.ts', status: 'added', added: -3, removed: Number.NaN },
  ])
  assert.equal(deduped.length, 2)
  assert.deepEqual(deduped[1], { path: 'src/b.ts', status: 'added', added: 0, removed: 0 })
  assert.equal(clampLineCount(Number.POSITIVE_INFINITY), 0)
  assert.deepEqual(summarizeTurnDiff(deduped), { fileCount: 2, totalAdded: 12, totalRemoved: 4 })
})

test('TurnDiffReviewBar uses typed UI primitives, safe deduping, and dismissible-guarded Dialog', () => {
  const src = readFileSync(resolve(REPO_ROOT, 'apps/web/src/components/TurnDiffReviewBar.tsx'), 'utf8')
  assert.match(src, /SectionCard/)
  assert.match(src, /Dialog/)
  assert.match(src, /dedupeSafeTurnFiles/)
  assert.match(src, /dismissible=\{!effectiveBusy\}/)
  assert.doesNotMatch(src, /modal-backdrop|role="dialog"/)
})

test('git internals are refused at any depth and in any letter case', () => {
  for (const path of ['sub/.git/config', '.GIT/config', 'a/b/.Git/hooks/pre-commit']) {
    assert.equal(isSafeRepoRelativePath(path), false, path)
  }
  assert.equal(isSafeRepoRelativePath('src/.gitignore'), true)
})
