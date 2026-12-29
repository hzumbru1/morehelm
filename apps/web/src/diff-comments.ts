/** Line comments on diffs: what a selected range is called and how it reaches the agent. */

export interface DiffRow {
  kind: 'add' | 'del' | 'ctx' | 'meta'
  /** The line as shown, sign included. */
  text: string
  oldLine?: number
  newLine?: number
}

export interface DiffComment {
  id: string
  file: string
  /** "line 4", "lines 4-9" or "removed line 4 (old numbering)". */
  lines: string
  quote: string
  text: string
}

/** Keeps one huge selection from swallowing the prompt. */
const MAX_QUOTE_LINES = 80

export function parseUnifiedDiff(diff: string): DiffRow[] {
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  return diff
    .replace(/\n$/, '')
    .split('\n')
    .map((text): DiffRow => {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text)
      if (header) {
        oldLine = Number(header[1])
        newLine = Number(header[2])
        inHunk = true
        return { kind: 'meta', text }
      }
      if (text.startsWith('diff --git')) inHunk = false
      if (!inHunk || text.startsWith('\\')) return { kind: 'meta', text }
      if (text.startsWith('+')) return { kind: 'add', text, newLine: newLine++ }
      if (text.startsWith('-')) return { kind: 'del', text, oldLine: oldLine++ }
      return { kind: 'ctx', text, oldLine: oldLine++, newLine: newLine++ }
    })
}

/** One piece per file of a diff that covers several. */
export function splitDiff(diff: string): { path: string; diff: string; binary?: boolean }[] {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith('diff --git '))
    .map((part) => {
      // Renames have no `+++` line, so fall back to the second name in the header.
      const header = part.slice(0, part.indexOf('\n'))
      const path = /^\+\+\+ b\/(.*?)\t?$/m.exec(part)?.[1] ?? header.slice(header.lastIndexOf(' b/') + 3)
      return { path, diff: part, ...(/^Binary files /m.test(part) ? { binary: true } : {}) }
    })
}

/** A comment on rows `from`..`to` (either order), numbered in the new file unless only removals are picked. */
export function makeDiffComment(file: string, rows: readonly DiffRow[], from: number, to: number, text: string): DiffComment {
  const picked = rows.slice(Math.min(from, to), Math.max(from, to) + 1).filter((row) => row.kind !== 'meta')
  const added = picked.flatMap((row) => row.newLine ?? [])
  const numbers = added.length > 0 ? added : picked.flatMap((row) => row.oldLine ?? [])
  const first = numbers[0] ?? 0
  const last = numbers.at(-1) ?? first
  const span = first === last ? `line ${first}` : `lines ${first}-${last}`
  const quoted = picked.slice(0, MAX_QUOTE_LINES).map((row) => row.text)
  if (picked.length > MAX_QUOTE_LINES) quoted.push(`… ${picked.length - MAX_QUOTE_LINES} more lines`)
  return {
    id: crypto.randomUUID(),
    file,
    lines: added.length > 0 ? span : `removed ${span} (old numbering)`,
    quote: quoted.join('\n'),
    text: text.trim(),
  }
}

export function formatDiffComments(comments: readonly DiffComment[]): string {
  if (comments.length === 0) return ''
  const blocks = comments.map((comment, index) => {
    const longest = Math.max(2, ...(comment.quote.match(/`+/g) ?? []).map((run) => run.length))
    const fence = '`'.repeat(longest + 1)
    return `${index + 1}. ${comment.file}, ${comment.lines}\n${fence}diff\n${comment.quote}\n${fence}\n${comment.text}`
  })
  return ['Review comments on the changes:', ...blocks].join('\n\n')
}
