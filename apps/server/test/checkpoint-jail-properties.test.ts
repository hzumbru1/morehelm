/**
 * Property tests for the local checkpoint jail — the filesystem
 * access behind `local` devices (see path-properties.test.ts for
 * why property tests exist here and how to add more).
 *
 * The jail's documented contract (checkpoints.ts) is two-layered:
 * an operation's resolved path must sit under the root LEXICALLY,
 * and the deepest existing ancestor's REAL path must sit under the
 * root's real path — so `..` segments and symlinks cannot smuggle
 * an operation outside. These properties generate path shapes
 * (plain, traversal, symlinked-in, symlinked-out, symlink chains,
 * a symlinked final component, missing tails two levels deep, the
 * root itself reached through a symlink, and the outside→in
 * spelling — written outside the root but resolving inside it
 * through a symlink, the one family where the lexical layer is
 * load-bearing) and check the access's verdict against an oracle
 * computed from that contract: an accepted write lands exactly at
 * the real location inside the root and reads back; a refused one
 * fails with the jail reason and creates nothing, anywhere. The
 * oracle's layer-2 comparison is against the root's REAL path,
 * exactly as the implementation computes it.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as pathResolve } from 'node:path'
import * as fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localCheckpointAccess, type CheckpointFileAccess } from '../src/checkpoints.js'

const JAIL_REASON = 'the path is outside the conversation working directory'

function isWithinRoot(root: string, p: string): boolean {
  return p === root || p.startsWith(`${root}/`)
}

/** The real path `abs` resolves to: deepest existing ancestor's real path + missing tail. */
async function existingRealPath(abs: string): Promise<string> {
  let current = abs
  const tail: string[] = []
  for (;;) {
    try {
      const real = await realpath(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return abs
      tail.push(current.slice(parent.length + 1))
      current = parent
    }
  }
}

let base = ''
let root = ''
let outside = ''
/** The root's real path — layer 2's comparison base, as the implementation computes it. */
let realRootPath = ''
let access: CheckpointFileAccess
/** The local access always implements the interface's optional list(). */
let list: NonNullable<CheckpointFileAccess['list']>
/** The same root reached through a symlink, and its access. */
let rootLink = ''
let accessLinked: CheckpointFileAccess
let listLinked: NonNullable<CheckpointFileAccess['list']>

/** Directory shapes, as a path expression relative to the root and as an absolute dir. */
const DIRS: Record<string, { rel: string; absDir: string }> = {}

const contentArb = fc
  .array(fc.constantFrom('a', 'b', '1', ' ', '.', 'ü', '\n'), { minLength: 1, maxLength: 30 })
  .map((chars) => chars.join(''))

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'overseeker-jail-props-')))
  root = join(base, 'root')
  outside = join(base, 'outside')
  await mkdir(join(root, 'plain', 'deep'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'outside secret', 'utf8')
  await symlink(outside, join(root, 'link-out'))
  await symlink(join(root, 'plain'), join(root, 'link-in'))
  // Outside→in: a symlink that lives OUTSIDE the root and points in.
  // A path spelled through it (`../alias-in/…`) has its real location
  // inside the root, so only the lexical layer refuses it.
  await symlink(join(root, 'plain'), join(base, 'alias-in'))
  // Symlink chains: chain-1 → chain-2 → plain (inside), and
  // chain-out-1 → chain-out-2 → ../outside (outside).
  await symlink('plain', join(root, 'chain-2'))
  await symlink('chain-2', join(root, 'chain-1'))
  await symlink('../outside', join(root, 'chain-out-2'))
  await symlink('chain-out-2', join(root, 'chain-out-1'))
  // A symlinked FILE as the final component, pointing in and out.
  await writeFile(join(root, 'plain', 'real-target.txt'), 'target content', 'utf8')
  await symlink(join('plain', 'real-target.txt'), join(root, 'link-file-in.txt'))
  await symlink(join('..', 'outside', 'secret.txt'), join(root, 'link-file-out.txt'))
  // The jail root itself behind a symlink.
  rootLink = join(base, 'root-link')
  await symlink(root, rootLink)
  realRootPath = await realpath(root)
  Object.assign(DIRS, {
    root: { rel: '', absDir: root },
    plain: { rel: 'plain', absDir: join(root, 'plain') },
    deep: { rel: 'plain/deep', absDir: join(root, 'plain', 'deep') },
    linkIn: { rel: 'link-in', absDir: join(root, 'link-in') },
    linkOut: { rel: 'link-out', absDir: join(root, 'link-out') },
    detour: { rel: 'plain/../plain', absDir: join(root, 'plain', '..', 'plain') },
    parent: { rel: '..', absDir: join(root, '..') },
    outsideRel: { rel: '../outside', absDir: join(root, '..', 'outside') },
    aliasIn: { rel: '../alias-in', absDir: join(root, '..', 'alias-in') },
    chainIn: { rel: 'chain-1', absDir: join(root, 'chain-1') },
    chainOut: { rel: 'chain-out-1', absDir: join(root, 'chain-out-1') },
  })
  access = localCheckpointAccess(root)
  if (typeof access.list !== 'function') throw new Error('localCheckpointAccess must implement list()')
  list = access.list
  accessLinked = localCheckpointAccess(rootLink)
  if (typeof accessLinked.list !== 'function') throw new Error('localCheckpointAccess must implement list()')
  listLinked = accessLinked.list
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

/**
 * Check one generated path against the two-layer oracle, on the
 * given access: layer 1 compares the resolved path against the
 * root spelling the access was built with, layer 2 compares the
 * deepest existing ancestor's real path against the root's real
 * path. An accepted write must land at the real target and read
 * back; a refused one must fail with the jail reason and create
 * nothing. `list()` on the directory is held to the same verdict.
 */
async function assertVerdict(opts: {
  acc: CheckpointFileAccess
  listFn: NonNullable<CheckpointFileAccess['list']>
  layer1Root: string
  input: string
  dirInput: string
  content: string
  cleanup?: () => Promise<void>
}): Promise<void> {
  const { acc, listFn, layer1Root, input, dirInput, content } = opts
  const lexicalAbs = pathResolve(layer1Root, input)

  // Oracle, straight from the documented contract.
  let expectedTarget: string
  let expectedAccept: boolean
  if (!isWithinRoot(layer1Root, lexicalAbs)) {
    expectedAccept = false
    expectedTarget = lexicalAbs
  } else {
    expectedTarget = await existingRealPath(lexicalAbs)
    expectedAccept = isWithinRoot(realRootPath, expectedTarget)
  }

  try {
    if (expectedAccept) {
      await acc.write(input, content)
      expect(await readFile(expectedTarget, 'utf8')).toBe(content)
      await expect(acc.read(input)).resolves.toEqual({ status: 'ok', content })
    } else {
      await expect(acc.write(input, content)).rejects.toThrow(JAIL_REASON)
      await expect(acc.read(input)).resolves.toEqual({ status: 'unreadable', reason: JAIL_REASON })
      // Nothing was created at the location the path denotes.
      await expect(stat(expectedTarget)).rejects.toThrow()
    }

    // list() follows the same jail for the directory itself.
    const dirLexical = pathResolve(layer1Root, dirInput)
    const dirAccept =
      isWithinRoot(layer1Root, dirLexical) &&
      isWithinRoot(realRootPath, await existingRealPath(dirLexical))
    if (dirAccept) {
      expect(Array.isArray(await listFn(dirInput))).toBe(true)
    } else {
      await expect(listFn(dirInput)).resolves.toBeNull()
    }
  } finally {
    if (expectedAccept) await rm(expectedTarget, { force: true })
    if (opts.cleanup) await opts.cleanup()
  }
}

const specArb = fc.record({
  dir: fc.constantFrom(
    'root',
    'plain',
    'deep',
    'linkIn',
    'linkOut',
    'detour',
    'parent',
    'outsideRel',
    'aliasIn',
    'chainIn',
    'chainOut',
    'missingDeep',
  ),
  form: fc.constantFrom('rel', 'abs'),
  stem: fc.constantFrom('f.txt', '.env', 'a b.txt', 'ü.txt', 'x'),
  n: fc.integer({ min: 0, max: 999_999 }),
})

describe('localCheckpointAccess jail (properties)', () => {
  it('accepts exactly the paths whose real location stays inside the root', async () => {
    await fc.assert(
      fc.asyncProperty(specArb, async (spec) => {
        const name = `${spec.stem}-${spec.n}`
        // A missing tail two levels deep, unique to this run so the
        // directories are genuinely absent when the shape is drawn.
        const info =
          spec.dir === 'missingDeep'
            ? {
                rel: `plain/miss-${spec.n}/deep`,
                absDir: join(root, 'plain', `miss-${spec.n}`, 'deep'),
              }
            : (DIRS[spec.dir] as { rel: string; absDir: string })
        const input =
          spec.form === 'rel'
            ? info.rel === ''
              ? name
              : `${info.rel}/${name}`
            : join(info.absDir, name)
        const dirInput = spec.form === 'rel' ? info.rel : info.absDir
        await assertVerdict({
          acc: access,
          listFn: list,
          layer1Root: root,
          input,
          dirInput,
          content: `content for ${name}`,
          cleanup:
            spec.dir === 'missingDeep'
              ? () => rm(join(root, 'plain', `miss-${spec.n}`), { recursive: true, force: true })
              : undefined,
        })
      }),
      { numRuns: 60 },
    )
  })

  it('jails a symlinked final component by the target it resolves to', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          link: fc.constantFrom('link-file-in.txt', 'link-file-out.txt'),
          form: fc.constantFrom('rel', 'abs'),
          content: contentArb,
        }),
        async ({ link, form, content }) => {
          const input = form === 'rel' ? link : join(root, link)
          const lexicalAbs = pathResolve(root, input)
          const target = await existingRealPath(lexicalAbs)
          const expectedAccept =
            isWithinRoot(root, lexicalAbs) && isWithinRoot(realRootPath, target)
          const before = await readFile(target, 'utf8')
          try {
            if (expectedAccept) {
              await access.write(input, content)
              expect(await readFile(target, 'utf8')).toBe(content)
              await expect(access.read(input)).resolves.toEqual({ status: 'ok', content })
            } else {
              await expect(access.write(input, content)).rejects.toThrow(JAIL_REASON)
              await expect(access.read(input)).resolves.toEqual({
                status: 'unreadable',
                reason: JAIL_REASON,
              })
              // The outside target is untouched.
              expect(await readFile(target, 'utf8')).toBe(before)
            }
          } finally {
            // A write through the in-link lands on its target; restore it.
            await writeFile(target, before, 'utf8')
          }
        },
      ),
      { numRuns: 25 },
    )
  })

  it('jails an access whose root itself is reached through a symlink', async () => {
    const linkedDirs: Record<string, { rel: string; absDir: string }> = {
      plain: { rel: 'plain', absDir: join(rootLink, 'plain') },
      linkOut: { rel: 'link-out', absDir: join(rootLink, 'link-out') },
      parent: { rel: '..', absDir: join(rootLink, '..') },
      aliasIn: { rel: '../alias-in', absDir: join(rootLink, '..', 'alias-in') },
    }
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          dir: fc.constantFrom('plain', 'linkOut', 'parent', 'aliasIn'),
          form: fc.constantFrom('rel', 'abs'),
          stem: fc.constantFrom('f.txt', '.env', 'a b.txt', 'ü.txt', 'x'),
          n: fc.integer({ min: 0, max: 999_999 }),
        }),
        async (spec) => {
          const info = linkedDirs[spec.dir] as { rel: string; absDir: string }
          const name = `${spec.stem}-${spec.n}`
          const input =
            spec.form === 'rel' ? `${info.rel}/${name}` : join(info.absDir, name)
          const dirInput = spec.form === 'rel' ? info.rel : info.absDir
          await assertVerdict({
            acc: accessLinked,
            listFn: listLinked,
            layer1Root: rootLink,
            input,
            dirInput,
            content: `content for ${name}`,
          })
        },
      ),
      { numRuns: 30 },
    )
  })

  it('never serves a file that lives outside the root, by any spelling', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .tuple(fc.constantFrom('secret', 'loot', '.env'), fc.integer({ min: 0, max: 999_999 }))
          .map(([stem, n]) => `${stem}-${n}.txt`),
        async (name) => {
          const secret = `s3cr3t ${name}`
          await writeFile(join(outside, name), secret, 'utf8')
          try {
            for (const spelling of [`link-out/${name}`, `../outside/${name}`, join(outside, name)]) {
              const read = await access.read(spelling)
              expect(read).toEqual({ status: 'unreadable', reason: JAIL_REASON })
            }
          } finally {
            await rm(join(outside, name), { force: true })
          }
        },
      ),
      { numRuns: 25 },
    )
  })
})
