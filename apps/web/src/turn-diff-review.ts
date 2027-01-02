export type TurnFileStatus = 'modified' | 'added' | 'deleted' | 'renamed'

export interface TurnChangedFile {
  path: string
  status: TurnFileStatus
  added: number
  removed: number
}

export interface TurnDiffSummary {
  fileCount: number
  totalAdded: number
  totalRemoved: number
}

export function clampLineCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Validate a repo-relative path before passing it to diff/revert callbacks.
 * Rejects leading/trailing whitespace, absolute paths, parent traversal (`..`),
 * `.git` internal paths, NUL/control characters, backslashes, leading `-`
 * (git option injection), and leading `:` (git pathspec magic).
 */
export function isSafeRepoRelativePath(raw: string): boolean {
  if (typeof raw !== 'string') return false
  if (!raw || raw.length > 1024 || raw !== raw.trim()) return false
  if (/[\0-\x1f\x7f\u2028\u2029]/.test(raw)) return false
  if (raw.startsWith('/') || raw.startsWith('-') || raw.startsWith(':') || raw.includes('\\')) return false
  if (/^[A-Za-z]:/.test(raw)) return false
  const segments = raw.split('/')
  // Submodules nest `.git`, and macOS and Windows ignore letter case.
  if (segments.some((seg) => seg.toLowerCase() === '.git')) return false
  return segments.every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** Filter to valid repo-relative paths and deduplicate by path (first-seen wins). */
export function dedupeSafeTurnFiles(files: readonly TurnChangedFile[]): TurnChangedFile[] {
  const seen = new Set<string>()
  const out: TurnChangedFile[] = []
  for (const file of files) {
    if (!isSafeRepoRelativePath(file.path) || seen.has(file.path)) continue
    seen.add(file.path)
    out.push({
      ...file,
      added: clampLineCount(file.added),
      removed: clampLineCount(file.removed),
    })
  }
  return out
}

export function summarizeTurnDiff(files: readonly TurnChangedFile[]): TurnDiffSummary {
  const safe = dedupeSafeTurnFiles(files)
  let totalAdded = 0
  let totalRemoved = 0
  for (const file of safe) {
    totalAdded += file.added
    totalRemoved += file.removed
  }
  return {
    fileCount: safe.length,
    totalAdded,
    totalRemoved,
  }
}
