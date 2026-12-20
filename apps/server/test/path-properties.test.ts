/**
 * Property tests for the path seams (see also
 * checkpoint-jail-properties.test.ts and
 * snapshot-alignment-properties.test.ts).
 *
 * WHY THESE EXIST
 * ---------------
 * The worst checkpoint bugs in this codebase were path/string bugs
 * that example-based tests structurally missed: nobody hand-writes
 * the input `.env` next to a genuine `env` file, so a resolver that
 * ate leading dots could slip past example-based coverage. Property tests invert the
 * economics: instead of enumerating cases, each test states an
 * invariant of the documented contract and lets fast-check generate
 * hundreds of adversarial inputs — dotfiles, dot-directories,
 * leading `./` / `../` runs, mixed separators, empty segments,
 * trailing dots, spaces, non-ASCII — and shrink any failure to a
 * minimal counterexample.
 *
 * HOW TO ADD A PROPERTY FOR A NEW SEAM
 * ------------------------------------
 * 1. Read the seam's documented contract first (the doc comments are
 *    the spec here). A property must encode the INTENDED contract,
 *    not whatever the code happens to do today — if a generated case
 *    fails, decide which side is wrong before touching either.
 * 2. Build a generator weighted toward the pathological shapes of
 *    the seam's domain (see `bodySegment` below), not uniform random
 *    strings: uniform noise almost never produces a leading `../`
 *    run followed by a dotfile.
 * 3. Assert invariants (containment, preservation, round-trip,
 *    acceptance-implies-shape), not a re-implementation of the
 *    function — a property that recomputes the expected output with
 *    the same algorithm proves nothing.
 * 4. Keep numRuns bounded (hundreds for pure functions, tens when
 *    each run touches the filesystem) so the suite stays fast.
 *
 * HOW TO REPLAY A FAILURE
 * -----------------------
 * A failing run prints the counterexample plus a seed and path,
 * e.g. `seed: 1234, path: "5:2:1"`. Paste them into the assert:
 *   fc.assert(prop, { seed: 1234, path: '5:2:1' })
 * to replay the exact case deterministically while you debug, and
 * keep the shrunk counterexample as a regression example. Remove
 * the pinned seed before committing (unless the property is
 * quarantined as a known-bug `it.fails`, where the counterexample
 * belongs in a comment).
 */
import { posix } from 'node:path'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { resolveCheckpointPath } from '../src/checkpoints.js'
import { MAX_CWD_LENGTH, parseConversationCwd } from '../src/routes/conversations.js'

const BS = String.fromCharCode(92) // backslash, spelled out to keep the generators readable

/** Split on both separator spellings, the way the path seams treat them. */
function segmentsOf(p: string): string[] {
  return p.replaceAll(BS, '/').split('/')
}
function firstSegment(p: string): string {
  return segmentsOf(p)[0] ?? ''
}
function finalSegment(p: string): string {
  return segmentsOf(p).pop() ?? ''
}
/** A cwd with its trailing separators removed, mirroring the resolver's join base. */
function rootOf(cwd: string): string {
  let end = cwd.length
  while (end > 0 && (cwd[end - 1] === '/' || cwd[end - 1] === BS)) end -= 1
  return cwd.slice(0, end)
}

/* ------------------------------------------------------------ generators */

/** One leading dot segment, in either separator spelling. */
const dotRunPiece = fc.constantFrom('./', '../', `.${BS}`, `..${BS}`)
const leadingRun = fc
  .array(dotRunPiece, { minLength: 0, maxLength: 3 })
  .map((parts) => parts.join(''))

/**
 * Filename material weighted toward the shapes example tests miss:
 * dotfiles, dot-directories, dot-runs that are NOT segments, trailing
 * dots, spaces, non-ASCII. Never exactly `.` or `..` (those are the
 * wild generator's job) and never containing a colon, so a joined
 * body is always a relative path; one entry carries an embedded
 * backslash (see its comment) and otherwise no segment contains a
 * separator.
 */
const bodySegment = fc.constantFrom(
  'a',
  'file.txt',
  'src',
  '.env',
  '.env.local',
  '.gitignore',
  '.github',
  '.config',
  '...',
  '....',
  '..env',
  'env..',
  'x.',
  'a b',
  'üñï.txt',
  'deep dir',
  // A segment carrying its own backslash: split on both separator
  // spellings (as every seam here does) it behaves as two ordinary
  // segments, and the properties below are all separator-agnostic.
  `a${BS}b.txt`,
)
const bodySegmentOrEmpty = fc.oneof(bodySegment, fc.constant(''))

const bodyPath = fc
  .tuple(
    bodySegment,
    fc.array(bodySegmentOrEmpty, { minLength: 0, maxLength: 4 }),
    fc.constantFrom('/', BS),
  )
  .map(([first, rest, sep]) => [first, ...rest].join(sep))

/** A relative path: an optional leading dot-segment run, then ordinary segments. */
const relativePath = fc.tuple(leadingRun, bodyPath).map(([run, body]) => run + body)

/** A relative path whose segments are joined by `/` only (for posix normalisation). */
const posixRelativePath = fc
  .tuple(
    leadingRun,
    fc
      .tuple(bodySegment, fc.array(bodySegmentOrEmpty, { minLength: 0, maxLength: 4 }))
      .map(([first, rest]) => [first, ...rest].join('/')),
  )
  .map(([run, body]) => run + body)

/**
 * The wild relative path: segments may be exactly `.` / `..` anywhere
 * (interior traversal is the jail's problem, not the resolver's — the
 * resolver only promises to strip the LEADING run). The first segment
 * is non-empty so the joined string is always relative.
 */
const wildSegment = fc.constantFrom('a', 'file.txt', '.env', '.', '..', '...', '....', '..env', '', 'x y', `a${BS}b.txt`)
const wildPath = fc
  .tuple(
    fc.constantFrom('a', '.env', '.', '..', '...', 'x'),
    fc.array(wildSegment, { minLength: 0, maxLength: 4 }),
    fc.constantFrom('/', BS),
  )
  .map(([first, rest, sep]) => [first, ...rest].join(sep))
const wildRelativePath = fc.tuple(leadingRun, wildPath).map(([run, body]) => run + body)

/** A relative path whose first segment is a dotfile/dot-directory name. */
const dotfileFirstPath = fc
  .tuple(
    fc.constantFrom('.env', '.gitignore', '.config', '...', '..env', '.env.local'),
    fc.array(bodySegmentOrEmpty, { minLength: 0, maxLength: 3 }),
    fc.constantFrom('/', BS),
  )
  .map(([first, rest, sep]) => [first, ...rest].join(sep))

const cwdArb = fc.constantFrom('/work', '/work/', '/work//', '/a b/ü', '/', `C:${BS}work`, `C:${BS}work${BS}`)

/* ------------------------------------- seam (a): resolveCheckpointPath */

describe('resolveCheckpointPath (properties)', () => {
  it('joins relative paths under the cwd with no leading dot segment left', () => {
    fc.assert(
      fc.property(cwdArb, fc.oneof(relativePath, wildRelativePath, dotfileFirstPath), (cwd, input) => {
        const root = rootOf(cwd)
        const resolved = resolveCheckpointPath(cwd, input)
        expect(resolved.startsWith(`${root}/`)).toBe(true)
        const remainder = resolved.slice(root.length + 1)
        // The strip is complete: whatever follows the cwd never opens
        // with a `.` / `..` segment (a dotfile segment is fine).
        expect(remainder === '' || (firstSegment(remainder) !== '.' && firstSegment(remainder) !== '..')).toBe(true)
      }),
      { numRuns: 300 },
    )
  })

  it('keeps the normalised result inside the root when no segment traverses', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('/work', '/work/', '/a b/ü', '/'),
        posixRelativePath,
        (cwd, input) => {
          const root = rootOf(cwd)
          const normalized = posix.normalize(resolveCheckpointPath(cwd, input))
          expect(normalized === root || normalized.startsWith(`${root}/`)).toBe(true)
        },
      ),
      { numRuns: 300 },
    )
  })

  it('never eats a filename character: the final segment survives resolution', () => {
    fc.assert(
      fc.property(cwdArb, fc.oneof(wildRelativePath, fc.constant('')), (cwd, input) => {
        const last = finalSegment(input)
        // A final segment that is exactly `.` / `..` denotes the
        // directory itself; the resolver may (and does) keep or drop
        // it, so the preservation promise does not apply to it.
        if (last === '.' || last === '..') return
        expect(finalSegment(resolveCheckpointPath(cwd, input))).toBe(last)
      }),
      { numRuns: 300 },
    )
  })

  it('never strips a leading dotfile segment', () => {
    fc.assert(
      fc.property(cwdArb, dotfileFirstPath, (cwd, input) => {
        const root = rootOf(cwd)
        const first = firstSegment(input)
        const remainder = resolveCheckpointPath(cwd, input).slice(root.length + 1)
        expect(
          remainder === first || remainder.startsWith(`${first}/`) || remainder.startsWith(`${first}${BS}`),
        ).toBe(true)
      }),
      { numRuns: 300 },
    )
  })

  it('passes absolute paths through byte-identically, whatever the cwd', () => {
    const posixAbsolute = fc
      .array(bodySegmentOrEmpty, { minLength: 1, maxLength: 3 })
      .map((segs) => `/${segs.join('/')}`)
    const windowsAbsolute = fc
      .tuple(
        fc.constantFrom('C:', 'D:', 'z:'),
        fc.constantFrom(BS, '/'),
        fc.array(bodySegmentOrEmpty, { minLength: 1, maxLength: 3 }),
      )
      .map(([drive, sep, segs]) => `${drive}${sep}${segs.join(sep)}`)
    fc.assert(
      fc.property(
        fc.oneof(posixAbsolute, windowsAbsolute),
        fc.oneof(cwdArb, fc.constant(null), fc.constant(undefined)),
        (abs, cwd) => {
          expect(resolveCheckpointPath(cwd, abs)).toBe(abs)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('leaves the path untouched when there is no cwd', () => {
    fc.assert(
      fc.property(fc.oneof(relativePath, wildRelativePath), (input) => {
        expect(resolveCheckpointPath(null, input)).toBe(input)
        expect(resolveCheckpointPath(undefined, input)).toBe(input)
        expect(resolveCheckpointPath('', input)).toBe(input)
      }),
      { numRuns: 200 },
    )
  })

  it('is idempotent: resolving a resolved path changes nothing', () => {
    fc.assert(
      fc.property(cwdArb, fc.oneof(relativePath, wildRelativePath, dotfileFirstPath), (cwd, input) => {
        const resolved = resolveCheckpointPath(cwd, input)
        expect(resolveCheckpointPath(cwd, resolved)).toBe(resolved)
      }),
      { numRuns: 300 },
    )
  })

  it('round-trips: relativising a resolved path and resolving again is a fixpoint', () => {
    // Scoped to inputs whose stripped remainder does not itself open
    // with a separator (the wild generator can produce `./` + an empty
    // segment, whose remainder starts with `/` and therefore denotes
    // the same file without being a fixpoint of the resolver — the
    // resolver's contract covers the leading dot-run, not separator
    // canonicalisation).
    fc.assert(
      fc.property(cwdArb, fc.oneof(relativePath, dotfileFirstPath, fc.constant('')), (cwd, input) => {
        const root = rootOf(cwd)
        const resolved = resolveCheckpointPath(cwd, input)
        const rel = resolved.slice(root.length + 1)
        expect(resolveCheckpointPath(cwd, rel)).toBe(resolved)
      }),
      { numRuns: 300 },
    )
  })
})

/* ------------------------------------- seam (c): parseConversationCwd */

describe('parseConversationCwd (properties)', () => {
  const piece = fc.constantFrom('a', 'bc', '/', BS, '..', '.', ' ', 'C:', 'ü', '\0', 'x'.repeat(30))
  const messyCwd = fc.array(piece, { minLength: 0, maxLength: 14 }).map((parts) => parts.join(''))

  it('returns null for non-strings and blank strings (the "no directory" cases)', () => {
    for (const value of [undefined, null, 42, true, {}, [], ['x']] as unknown[]) {
      expect(parseConversationCwd(value)).toBeNull()
    }
    fc.assert(
      fc.property(fc.constantFrom('', ' ', '   ', '\t\n '), (input) => {
        expect(parseConversationCwd(input)).toBeNull()
      }),
      { numRuns: 10 },
    )
  })

  it('acceptance implies shape: trimmed, absolute, no traversal segment, no NUL, within the cap', () => {
    fc.assert(
      fc.property(messyCwd, (input) => {
        let accepted: string | null
        try {
          accepted = parseConversationCwd(input)
        } catch {
          return // rejection is always a legal outcome for messy input
        }
        if (accepted === null) return
        expect(accepted).toBe(input.trim())
        const isAbsolute =
          accepted.startsWith('/') ||
          (/^[A-Za-z]:/.test(accepted) && (accepted[2] === '/' || accepted[2] === BS))
        expect(isAbsolute).toBe(true)
        expect(accepted.includes('\0')).toBe(false)
        expect(accepted.length).toBeLessThanOrEqual(MAX_CWD_LENGTH)
        expect(segmentsOf(accepted).includes('..')).toBe(false)
      }),
      { numRuns: 300 },
    )
  })

  it('always rejects a string containing a NUL', () => {
    fc.assert(
      fc.property(
        fc.tuple(messyCwd, messyCwd).map(([a, b]) => `${a}\0${b}`),
        (input) => {
          expect(() => parseConversationCwd(input)).toThrow()
        },
      ),
      { numRuns: 100 },
    )
  })

  it('always rejects a non-blank relative string', () => {
    const relativeCwd = fc
      .tuple(
        fc.constantFrom('a', 'rel', '.', '..', 'x y'),
        fc.array(fc.constantFrom('/a', '/..', '/.env', 'b', '/', `${BS}win`), {
          minLength: 0,
          maxLength: 4,
        }),
      )
      .map(([first, rest]) => first + rest.join(''))
    fc.assert(
      fc.property(relativeCwd, (input) => {
        expect(() => parseConversationCwd(input)).toThrow()
      }),
      { numRuns: 200 },
    )
  })

  it('accepts well-formed absolute paths verbatim (trimmed)', () => {
    const safeSegment = fc.constantFrom('a', 'proj', '.config', '...', '....', '..b', 'x y', 'ü', '', `a${BS}b`)
    const validPosix = fc
      .array(safeSegment, { minLength: 1, maxLength: 4 })
      .map((segs) => `/${segs.join('/')}`)
    const validWindows = fc.oneof(
      fc.array(safeSegment, { minLength: 1, maxLength: 3 }).map((segs) => `C:${BS}${segs.join(BS)}`),
      fc.array(safeSegment, { minLength: 1, maxLength: 3 }).map((segs) => `D:/${segs.join('/')}`),
    )
    fc.assert(
      fc.property(
        fc.oneof(validPosix, validWindows),
        fc.constantFrom('', ' ', '  '),
        (input, pad) => {
          expect(parseConversationCwd(input)).toBe(input)
          expect(parseConversationCwd(`${pad}${input} `)).toBe(input)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('always rejects a path longer than the cap, absolute or not', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: MAX_CWD_LENGTH, max: MAX_CWD_LENGTH + 100 }),
        fc.constantFrom('/', ''),
        (n, prefix) => {
          expect(() => parseConversationCwd(prefix + 'a'.repeat(n))).toThrow()
        },
      ),
      { numRuns: 50 },
    )
  })
})
