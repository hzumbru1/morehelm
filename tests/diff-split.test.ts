import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitDiff } from '../apps/web/src/diff-comments.ts'

test('a diff of several files is cut into one piece per file', () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-diff --git a/not b/not
+two
diff --git a/old name b/new name
similarity index 100%
rename from old name
rename to new name
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`
  const files = splitDiff(diff)
  assert.deepEqual(files.map((f) => f.path), ['a.ts', 'new name', 'img.png'])
  assert.match(files[0]!.diff, /^diff --git a\/a\.ts[\s\S]*\+two\n$/)
  assert.deepEqual(files.map((f) => f.binary ?? false), [false, false, true])
  assert.deepEqual(splitDiff(''), [])
})
