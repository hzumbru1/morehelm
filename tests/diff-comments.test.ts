import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatDiffComments, makeDiffComment, parseUnifiedDiff } from '../apps/web/src/diff-comments.ts'

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,4 @@ function f() {
 keep
-old one
+new one
+---not a header
\\ No newline at end of file
`

test('numbers each line of a unified diff', () => {
  assert.deepEqual(
    parseUnifiedDiff(DIFF).map((row) => [row.kind, row.oldLine ?? null, row.newLine ?? null]),
    [
      ['meta', null, null],
      ['meta', null, null],
      ['meta', null, null],
      ['meta', null, null],
      ['ctx', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
      ['meta', null, null],
    ],
  )
})

test('a comment names the file, the lines and quotes the code', () => {
  const rows = parseUnifiedDiff(DIFF)
  // Selected bottom-up, across a removed line: numbered in the new file.
  const range = makeDiffComment('src/a.ts', rows, 7, 4, '  Why?  ')
  assert.equal(range.lines, 'lines 10-12')
  const removed = makeDiffComment('src/a.ts', rows, 5, 5, 'Keep this')
  assert.equal(removed.lines, 'removed line 11 (old numbering)')
  assert.equal(
    formatDiffComments([removed, range]),
    [
      'Review comments on the changes:',
      '1. src/a.ts, removed line 11 (old numbering)\n```diff\n-old one\n```\nKeep this',
      '2. src/a.ts, lines 10-12\n```diff\n keep\n-old one\n+new one\n+---not a header\n```\nWhy?',
    ].join('\n\n'),
  )
  assert.equal(formatDiffComments([]), '')
})

test('code holding a fence cannot close the quote', () => {
  const rows = parseUnifiedDiff('@@ -0,0 +1 @@\n+```sh\n')
  assert.match(formatDiffComments([makeDiffComment('r.md', rows, 1, 1, 'x')]), /````diff\n\+```sh\n````/)
})
