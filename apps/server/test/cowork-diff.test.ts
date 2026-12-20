/**
 * Cowork diff-renderer tests (see docs/cowork-ux.md §2).
 *
 * `computeUnifiedDiff` in apps/web/src/components/DiffView.tsx is a pure
 * function (line-LCS unified diff, 3 lines of context, whole-file fallback
 * over 500 lines), so it is exercised directly here — the web package has
 * no test runner of its own, and the server suite's Vitest transforms the
 * TSX module fine (only the pure exports are imported; the React
 * components in the same file are never rendered).
 *
 * Covered: empty diff, add-only, delete-only, no-trailing-newline handling,
 * CRLF normalisation, context trimming/merging, the large-file fallback
 * (and its 500-line boundary), plus the path helpers the diff view and the
 * file tree rely on (`resolveAgentPath` traversal handling,
 * `editTargetPath`, `isDiffTool`).
 */
import { describe, expect, it } from 'vitest'
import {
  computeUnifiedDiff,
  editTargetPath,
  isDiffTool,
  resolveAgentPath,
  type DiffLine,
} from '../../web/src/components/DiffView.js'

function lines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join('\n') + '\n'
}

describe('computeUnifiedDiff', () => {
  it('returns no hunks for identical content (the empty diff)', () => {
    expect(computeUnifiedDiff('', '')).toEqual([])
    expect(computeUnifiedDiff('same\nlines\n', 'same\nlines\n')).toEqual([])
    expect(computeUnifiedDiff('one line', 'one line')).toEqual([])
  })

  it('renders an add-only diff as one hunk of additions', () => {
    const hunks = computeUnifiedDiff('', 'one\ntwo\n')
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ oldStart: 1, oldCount: 0, newStart: 1, newCount: 2 })
    expect(hunks[0]?.lines).toEqual([
      { type: '+', text: 'one' },
      { type: '+', text: 'two' },
    ])
  })

  it('renders a delete-only diff as one hunk of removals', () => {
    const hunks = computeUnifiedDiff('one\ntwo\n', '')
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ oldStart: 1, oldCount: 2, newStart: 1, newCount: 0 })
    expect(hunks[0]?.lines).toEqual([
      { type: '-', text: 'one' },
      { type: '-', text: 'two' },
    ])
  })

  it('treats a trailing-newline-only difference as no change', () => {
    // splitLines drops the final empty segment, so "a\nb" and "a\nb\n" are
    // the same two lines. A file that only gains/loses its final newline
    // shows "No changes" — recorded here as the renderer's contract.
    expect(computeUnifiedDiff('a\nb', 'a\nb\n')).toEqual([])
    expect(computeUnifiedDiff('a\nb\n', 'a\nb')).toEqual([])
    // …while a real last-line change without a trailing newline still diffs.
    const hunks = computeUnifiedDiff('a\nb', 'a\nc')
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.lines).toEqual([
      { type: ' ', text: 'a' },
      { type: '-', text: 'b' },
      { type: '+', text: 'c' },
    ])
  })

  it('normalises CRLF line endings before diffing', () => {
    expect(computeUnifiedDiff('a\r\nb\r\n', 'a\nb\n')).toEqual([])
    const hunks = computeUnifiedDiff('a\r\nb\r\n', 'a\r\nc\r\n')
    expect(hunks[0]?.lines.map((line: DiffLine) => line.text)).toEqual(['a', 'b', 'c'])
  })

  it('keeps exactly 3 lines of context around a mid-file change', () => {
    const before = lines(10)
    const after = before.replace('line 5', 'line five')
    const hunks = computeUnifiedDiff(before, after)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ oldStart: 2, oldCount: 7, newStart: 2, newCount: 7 })
    expect(hunks[0]?.lines.map((line: DiffLine) => `${line.type}${line.text}`)).toEqual([
      ' line 2',
      ' line 3',
      ' line 4',
      '-line 5',
      '+line five',
      ' line 6',
      ' line 7',
      ' line 8',
    ])
  })

  it('splits distant changes into separate hunks with correct starts', () => {
    const before = lines(20)
    const after = before.replace('line 2', 'LINE 2').replace('line 19', 'LINE 19')
    const hunks = computeUnifiedDiff(before, after)
    expect(hunks).toHaveLength(2)
    expect(hunks[0]?.oldStart).toBe(1)
    expect(hunks[1]?.oldStart).toBe(16)
    expect(hunks[1]?.lines[3]).toEqual({ type: '-', text: 'line 19' })
  })

  it('merges changes separated by at most 2×context unchanged lines', () => {
    const before = lines(12)
    // Changes at lines 3 and 8: 4 unchanged lines between them (≤ 2×3), so
    // they share one hunk spanning the whole file.
    const after = before.replace('line 3', 'LINE 3').replace('line 8', 'LINE 8')
    const hunks = computeUnifiedDiff(before, after)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.oldCount).toBe(11)
  })

  it('falls back to a single whole-file hunk over 500 lines', () => {
    const before = lines(501)
    const after = before.replace('line 250', 'changed')
    const hunks = computeUnifiedDiff(before, after)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]).toMatchObject({ oldStart: 1, oldCount: 501, newStart: 1, newCount: 501 })
    expect(hunks[0]?.lines).toHaveLength(1002)
    expect(hunks[0]?.lines[0]?.type).toBe('-')
    expect(hunks[0]?.lines[500]?.type).toBe('-')
    expect(hunks[0]?.lines[501]?.type).toBe('+')
  })

  it('still uses the LCS path at exactly 500 lines', () => {
    const before = lines(500)
    const after = before.replace('line 500', 'changed')
    const hunks = computeUnifiedDiff(before, after)
    expect(hunks).toHaveLength(1)
    // A focused hunk (context + one -/+ pair), not 1000 whole-file lines.
    expect(hunks[0]?.lines.length).toBeLessThan(10)
    expect(hunks[0]?.lines).toContainEqual({ type: '-', text: 'line 500' })
    expect(hunks[0]?.lines).toContainEqual({ type: '+', text: 'changed' })
  })

  it('handles an empty-to-large and large-to-empty diff through the fallback', () => {
    const big = lines(600)
    const added = computeUnifiedDiff('', big)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ oldCount: 0, newCount: 600 })
    expect(added[0]?.lines.every((line: DiffLine) => line.type === '+')).toBe(true)
    const removed = computeUnifiedDiff(big, '')
    expect(removed[0]).toMatchObject({ oldCount: 600, newCount: 0 })
    expect(removed[0]?.lines.every((line: DiffLine) => line.type === '-')).toBe(true)
  })
})

describe('resolveAgentPath', () => {
  it('joins relative tool paths onto the conversation cwd', () => {
    expect(resolveAgentPath('/work', 'src/a.ts')).toBe('/work/src/a.ts')
    expect(resolveAgentPath('/work/', 'src/a.ts')).toBe('/work/src/a.ts')
    expect(resolveAgentPath('/work', './src/a.ts')).toBe('/work/src/a.ts')
  })

  it('passes absolute paths through unchanged', () => {
    expect(resolveAgentPath('/work', '/elsewhere/b.ts')).toBe('/elsewhere/b.ts')
    expect(resolveAgentPath('/work', 'C:\\repo\\b.ts')).toBe('C:\\repo\\b.ts')
  })

  it('leaves the path as-is when the conversation has no cwd', () => {
    expect(resolveAgentPath(undefined, 'rel.ts')).toBe('rel.ts')
  })

  it('cannot be led above the cwd by leading ../ segments', () => {
    // The leading run of '.'/'/' characters is stripped before joining, so
    // a tool path that tries to climb out of the workspace lands inside it
    // instead. (Interior segments are the device resolver's business; the
    // diff view only ever reads through this resolved path.)
    expect(resolveAgentPath('/work', '../secret.txt')).toBe('/work/secret.txt')
    expect(resolveAgentPath('/work', '../../etc/passwd')).toBe('/work/etc/passwd')
    expect(resolveAgentPath('/work', '....//secret.txt')).toBe('/work/secret.txt')
  })
})

describe('editTargetPath / isDiffTool', () => {
  it('reads the target path from the tool-arg spellings OpenCode uses', () => {
    expect(editTargetPath({ path: 'a.ts' })).toBe('a.ts')
    expect(editTargetPath({ filePath: 'b.ts' })).toBe('b.ts')
    expect(editTargetPath({ file: 'c.ts' })).toBe('c.ts')
    expect(editTargetPath({ path: 42 })).toBeNull()
    expect(editTargetPath({})).toBeNull()
    expect(editTargetPath(null)).toBeNull()
    expect(editTargetPath('a.ts')).toBeNull()
  })

  it('recognises exactly the edit/write/patch tools, case-insensitively', () => {
    expect(isDiffTool('edit')).toBe(true)
    expect(isDiffTool('Write')).toBe(true)
    expect(isDiffTool(' patch ')).toBe(true)
    expect(isDiffTool('read')).toBe(false)
    expect(isDiffTool('bash')).toBe(false)
  })
})
