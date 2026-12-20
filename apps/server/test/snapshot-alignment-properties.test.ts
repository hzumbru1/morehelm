/**
 * Property tests for snapshot/tracker key alignment — the seam
 * where the dotfile bug hid a second time (see
 * path-properties.test.ts for why property tests exist here).
 *
 * The run-start snapshot keys files by the paths its walk produces
 * (real on-disk names, dots intact); the tracker looks pre-images
 * up by the path it resolves from the tool call. If those two key
 * spellings ever disagree for the same file, the snapshot lookup
 * misses and capture silently falls back to a live read — which,
 * for a file the run has already edited, records the NEW content
 * as the "pre-image". These properties generate trees full of
 * dotfiles and dot-directories (two levels deep), snapshot them,
 * then drive the real tracker with post-edit observations —
 * modifications, creations, and deletions — and require every
 * entry to carry the right kind and the file's true run-start
 * content (or proven absence, for a creation) as its pre-image.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CheckpointTracker,
  buildCheckpointSnapshot,
  localCheckpointAccess,
  resolveCheckpointPath,
} from '../src/checkpoints.js'

let base = ''

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'overseeker-align-props-')))
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

const dirName = fc.constantFrom('sub', '.config', '.github', 'deep dir')
/** A second directory level: two level-1 names joined (e.g. `.github/workflows`-style nesting). */
const nestedDirName = fc.tuple(dirName, dirName).map(([a, b]) => `${a}/${b}`)
const dirPath = fc.oneof(dirName, nestedDirName)
const fileName = fc.constantFrom('a.txt', '.env', '.env.local', 'x', 'ü.txt', '.hidden', 'a b.md')
const fileContent = fc
  .array(fc.constantFrom('a', 'b', '1', ' ', '.', 'ü', '\n'), { minLength: 0, maxLength: 30 })
  .map((chars) => chars.join(''))

interface FileSpec {
  dir: string
  name: string
  content: string
}

interface TreeSpec {
  runId: number
  dirs: string[]
  /** Files present at run start. */
  files: FileSpec[]
  /** Files the run creates (absent from the snapshot). */
  created: FileSpec[]
  /** Subset of `files` the run deletes; the rest are modified. */
  deleted: FileSpec[]
  modified: FileSpec[]
}

const treeArb: fc.Arbitrary<TreeSpec> = fc
  .record({
    runId: fc.integer({ min: 0, max: 999_999_999 }),
    dirs: fc.uniqueArray(dirPath, { minLength: 0, maxLength: 3 }),
    deleteCount: fc.integer({ min: 0, max: 2 }),
    createdPool: fc.array(fc.record({ name: fileName, content: fileContent }), {
      minLength: 0,
      maxLength: 2,
    }),
  })
  .chain((tree) =>
    // File directories are drawn from the tree's own directory set,
    // so nested files actually occur instead of being filtered away.
    fc
      .record({
        files: fc.array(
          fc.record({ dir: fc.constantFrom('', ...tree.dirs), name: fileName, content: fileContent }),
          { minLength: 1, maxLength: 5 },
        ),
        createdDirs: fc.array(fc.constantFrom('', ...tree.dirs), {
          minLength: 0,
          maxLength: 2,
        }),
      })
      .map(({ files, createdDirs }) => {
        // Each (dir, name) pair may appear once, across both the
        // run-start files and the run's creations.
        const seen = new Set<string>()
        const existing: FileSpec[] = []
        for (const f of files) {
          const key = `${f.dir}/${f.name}`
          if (seen.has(key)) continue
          seen.add(key)
          existing.push(f)
        }
        const created: FileSpec[] = []
        tree.createdPool.forEach((c, i) => {
          const dir = createdDirs[i] ?? ''
          const key = `${dir}/${c.name}`
          if (seen.has(key)) return
          seen.add(key)
          created.push({ dir, name: c.name, content: c.content })
        })
        const deleted = existing.slice(0, Math.min(tree.deleteCount, existing.length))
        const modified = existing.slice(deleted.length)
        return {
          runId: tree.runId,
          dirs: tree.dirs,
          files: existing,
          created,
          deleted,
          modified,
        }
      }),
  )
  .filter((tree) => tree.files.length > 0)

describe('snapshot/tracker key alignment (properties)', () => {
  it('the tracker finds every snapshot pre-image under the resolver spelling of the path', async () => {
    await fc.assert(
      fc.asyncProperty(treeArb, async (tree) => {
        const root = join(base, `run-${tree.runId}`)
        await mkdir(root, { recursive: true })
        try {
          for (const d of tree.dirs) await mkdir(join(root, d), { recursive: true })
          for (const f of tree.files) {
            await writeFile(join(root, f.dir, f.name), f.content, 'utf8')
          }

          const access = localCheckpointAccess(root)
          const snapshot = await buildCheckpointSnapshot(access, root)
          expect(snapshot).not.toBeNull()
          expect(snapshot?.complete).toBe(true)

          const relOf = (f: FileSpec) => (f.dir === '' ? f.name : `${f.dir}/${f.name}`)
          // Both spellings a tool call uses for the same file must hit
          // the snapshot under the exact key the walk produced.
          for (const f of tree.files) {
            for (const form of [relOf(f), `./${relOf(f)}`]) {
              const key = resolveCheckpointPath(root, form)
              expect(snapshot?.knownFiles.has(key)).toBe(true)
              expect(snapshot?.files.get(key)).toBe(f.content)
            }
          }

          // Now the run acts: it edits the modified files, deletes
          // the deleted ones, and creates new files the snapshot
          // has never seen. The tracker must still record the
          // run-start content as each pre-image — proof the snapshot
          // lookup hit rather than a live read — and must classify
          // creations and deletions by their true kinds.
          for (const f of tree.modified) {
            await writeFile(join(root, f.dir, f.name), `${f.content}\n--edited--`, 'utf8')
          }
          for (const f of tree.deleted) {
            await rm(join(root, f.dir, f.name), { force: true })
          }
          for (const f of tree.created) {
            await writeFile(join(root, f.dir, f.name), f.content, 'utf8')
          }
          const tracker = new CheckpointTracker(access, root, undefined, Promise.resolve(snapshot))
          for (const f of tree.modified) await tracker.observe('write', { path: relOf(f) })
          for (const f of tree.deleted) {
            await tracker.observe('patch', { patchText: `*** Delete File: ${relOf(f)}` })
          }
          for (const [i, f] of tree.created.entries()) {
            // Both creation drivers: a plain write, and a patch Add.
            if (i % 2 === 0) await tracker.observe('write', { path: relOf(f) })
            else await tracker.observe('patch', { patchText: `*** Add File: ${relOf(f)}` })
          }
          const entries = tracker.finalEntries()
          for (const f of tree.modified) {
            const entry = entries.find((e) => e.path === resolveCheckpointPath(root, relOf(f)))
            expect(entry?.captured).toBe(true)
            expect(entry?.kind).toBe('modified')
            expect(entry?.preimage).toBe(f.content)
          }
          for (const f of tree.deleted) {
            const entry = entries.find((e) => e.path === resolveCheckpointPath(root, relOf(f)))
            expect(entry?.captured).toBe(true)
            expect(entry?.kind).toBe('deleted')
            expect(entry?.existedBefore).toBe(true)
            expect(entry?.preimage).toBe(f.content)
          }
          for (const f of tree.created) {
            const entry = entries.find((e) => e.path === resolveCheckpointPath(root, relOf(f)))
            expect(entry?.captured).toBe(true)
            expect(entry?.kind).toBe('created')
            expect(entry?.existedBefore).toBe(false)
            expect(entry?.preimage).toBeNull()
          }
        } finally {
          await rm(root, { recursive: true, force: true })
        }
      }),
      { numRuns: 25 },
    )
  })
})
