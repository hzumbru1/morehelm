import { useEffect, useState } from 'react'
import type { Device } from '@morehelm/shared'
import { ApiError, errorMessage, readDeviceFile } from '../api.js'
import type { DiffComment, DiffRow } from '../diff-comments.js'
import { Banner } from '../ui/index.js'
import { CommentableDiff } from './CommentableDiff.js'

/**
 * Unified diffs for agent-proposed file edits, rendered without a diff
 * library: a small line-LCS diff with 3 lines of context (see
 * `computeUnifiedDiff`). The agent's edit payloads come from ACP
 * `tool_call` / `permission.request` events (`tool.call` args in the chat
 * stream); OpenCode's tools are `edit` (`{ path, oldString, newString,
 * replaceAll? }`), `write` (`{ path, content }`) and `patch`
 * (`{ patchText }` in OpenCode's patch grammar — shown verbatim, since
 * rendering that grammar as a diff would need its parser).
 *
 * Accept/Reject live in the permission box, not here: allowing the
 * permission request is what applies the edit (the agent only executes
 * after an allow), and rejecting it leaves the file untouched. This
 * component only shows what would change.
 */

export type DiffLineType = ' ' | '-' | '+'

export interface DiffLine {
  type: DiffLineType
  text: string
}

export interface DiffHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: DiffLine[]
}

/** Tool names this component can render a diff (or a readable preview) for. */
export const DIFF_TOOL_NAMES: ReadonlySet<string> = new Set(['edit', 'write', 'patch'])

export function isDiffTool(name: string): boolean {
  return DIFF_TOOL_NAMES.has(name.trim().toLowerCase())
}

/** Split text into lines without keeping the terminators. */
function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => line.replace(/\r$/, ''))
}

/**
 * Line diff between `before` and `after`, as unified hunks with 3 lines of
 * context. A longest-common-subsequence table drives it; inputs over
 * `maxLines` (500) lines fall back to a single whole-file hunk (all removals, then all
 * additions) so a huge file cannot wedge the UI with an O(n·m) table.
 */
export function computeUnifiedDiff(before: string, after: string, maxLines = 500): DiffHunk[] {
  const oldLines = splitLines(before)
  const newLines = splitLines(after)
  const context = 3

  // Whole-file fallback for large inputs.
  if (oldLines.length > maxLines || newLines.length > maxLines) {
    const lines: DiffLine[] = [
      ...oldLines.map((text): DiffLine => ({ type: '-', text })),
      ...newLines.map((text): DiffLine => ({ type: '+', text })),
    ]
    if (lines.length === 0) return []
    return [{ oldStart: 1, oldCount: oldLines.length, newStart: 1, newCount: newLines.length, lines }]
  }

  // LCS table: table[i][j] = LCS length of oldLines[i..] and newLines[j..].
  const width = newLines.length + 1
  const table = new Uint32Array((oldLines.length + 1) * width)
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      table[i * width + j] =
        oldLines[i] === newLines[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }

  // Walk the table into a flat op list.
  const ops: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: ' ', text: oldLines[i] as string })
      i++
      j++
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ type: '-', text: oldLines[i] as string })
      i++
    } else {
      ops.push({ type: '+', text: newLines[j] as string })
      j++
    }
  }
  while (i < oldLines.length) {
    ops.push({ type: '-', text: oldLines[i] as string })
    i++
  }
  while (j < newLines.length) {
    ops.push({ type: '+', text: newLines[j] as string })
    j++
  }

  // Group ops into hunks: a hunk covers changed lines plus `context`
  // unchanged lines on each side; hunks closer than 2×context merge.
  const hunks: DiffHunk[] = []
  const changedAt = ops.map((op, index) => (op.type === ' ' ? -1 : index)).filter((index) => index >= 0)
  if (changedAt.length === 0) return []
  let groupStart = Math.max(0, (changedAt[0] as number) - context)
  let groupEnd = Math.min(ops.length, (changedAt[changedAt.length - 1] as number) + context + 1)
  // Merge groups separated by at most 2×context unchanged lines.
  const groups: [number, number][] = []
  let start = groupStart
  let end = groupEnd
  for (const index of changedAt) {
    if (index - context <= end) {
      end = Math.min(ops.length, index + context + 1)
    } else {
      groups.push([start, end])
      start = Math.max(0, index - context)
      end = Math.min(ops.length, index + context + 1)
    }
  }
  groups.push([start, end])

  for (const [from, to] of groups) {
    const lines = ops.slice(from, to)
    let oldStart = 1
    let newStart = 1
    for (let k = 0; k < from; k++) {
      if (ops[k]?.type !== '+') oldStart++
      if (ops[k]?.type !== '-') newStart++
    }
    const oldCount = lines.filter((line) => line.type !== '+').length
    const newCount = lines.filter((line) => line.type !== '-').length
    hunks.push({ oldStart, oldCount, newStart, newCount, lines })
  }
  return hunks
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(args: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string') return value
  }
  return null
}

/** The file path an edit/write tool call targets, or null when absent. */
export function editTargetPath(args: unknown): string | null {
  if (!isRecord(args)) return null
  return stringField(args, 'path', 'filePath', 'file')
}

/**
 * Resolve a tool-call path against the conversation's working directory:
 * absolute paths pass through, relative ones are joined onto `cwd` (the
 * agent resolves them the same way). A missing cwd leaves the path as-is
 * and the device resolves it against its home/session directory.
 */
export function resolveAgentPath(cwd: string | undefined, path: string): string {
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) return path
  if (!cwd) return path
  return `${cwd.replace(/[\\/]+$/, '')}/${path.replace(/^[./]+/, '')}`
}

function hunkRows(hunk: DiffHunk): DiffRow[] {
  let oldLine = hunk.oldStart
  let newLine = hunk.newStart
  return hunk.lines.map((line): DiffRow => {
    const text = `${line.type}${line.text}`
    if (line.type === '+') return { kind: 'add', text, newLine: newLine++ }
    if (line.type === '-') return { kind: 'del', text, oldLine: oldLine++ }
    return { kind: 'ctx', text, oldLine: oldLine++, newLine: newLine++ }
  })
}

/** Render one unified diff as lines with `+`/`-`/context styling. */
export function DiffView({
  hunks,
  filePath,
  excerpt = false,
  onComment,
}: {
  hunks: DiffHunk[]
  filePath: string
  /** The text is part of a file, so its line numbers would be wrong: leave them out. */
  excerpt?: boolean
  onComment?: (comment: DiffComment) => void
}) {
  if (hunks.length === 0) {
    return <p className="empty-hint">No changes — the new content matches the file.</p>
  }
  return (
    <div className="diff" aria-label={`Diff for ${filePath}`}>
      {hunks.map((hunk, index) => (
        <div key={index} className="diff-hunk">
          {excerpt ? null : (
            <div className="diff-hunk-header">
              @@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@
            </div>
          )}
          <CommentableDiff
            file={filePath}
            rows={hunkRows(hunk)}
            onComment={excerpt ? undefined : onComment}
            rowClass={(row) => `diff-line ${row.kind}`}
          >
            {(row) => (
              <>
                <span className="diff-sign" aria-hidden="true">
                  {row.text[0]}
                </span>
                <span className="diff-text">{row.text.slice(1) || ' '}</span>
              </>
            )}
          </CommentableDiff>
        </div>
      ))}
    </div>
  )
}

interface DiffPreviewProps {
  toolName: string
  args: unknown
  /** Device the agent runs on; null when unknown (diff falls back to args only). */
  device: Device | null
  /** Conversation working directory, for resolving relative tool paths. */
  cwd?: string
}

/**
 * The proposed change for one `edit` / `write` / `patch` tool call.
 *
 * On an open-terminal device the current file is read first, so an `edit`
 * shows a real unified diff against the file as it is now (and a `write`
 * diffs the whole new content against the current file, or an empty file
 * when it does not exist yet). When the file cannot be read — a local
 * device has no files API, or the read fails — the raw old/new text is
 * shown instead so the proposal is still reviewable.
 */
export function DiffPreview({ toolName, args, device, cwd }: DiffPreviewProps) {
  const name = toolName.trim().toLowerCase()
  const [current, setCurrent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [readError, setReadError] = useState('')

  const target = editTargetPath(args)
  const resolvedPath = target ? resolveAgentPath(cwd, target) : null
  const canRead = device?.kind === 'open-terminal' && resolvedPath !== null && name !== 'patch'

  useEffect(() => {
    if (!canRead || !device || !resolvedPath) return
    let cancelled = false
    setLoading(true)
    setReadError('')
    setCurrent(null)
    readDeviceFile(device.id, resolvedPath)
      .then((file) => {
        if (!cancelled) setCurrent(file.content)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // A missing file is not an error here: the edit creates it.
        if (err instanceof ApiError && err.status === 404) {
          setCurrent('')
          return
        }
        setReadError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canRead, device?.id, resolvedPath])

  if (!isRecord(args)) {
    return <p className="empty-hint">No edit details were reported for this tool call.</p>
  }

  if (name === 'patch') {
    const patchText = stringField(args, 'patchText')
    return (
      <div className="diff-preview">
        {target ? <div className="diff-path">{target}</div> : null}
        <p className="muted small">
          Patch proposal (OpenCode patch format — shown as written; apply/reject is in the permission
          request).
        </p>
        <pre className="file-content">{patchText ?? 'No patch text was reported.'}</pre>
      </div>
    )
  }

  if (name === 'edit') {
    const oldString = stringField(args, 'oldString')
    const newString = stringField(args, 'newString')
    if (oldString === null || newString === null) {
      return <pre>{JSON.stringify(args, null, 2)}</pre>
    }
    const replaceAll = args.replaceAll === true
    if (loading) return <p className="empty-hint">Loading current file…</p>
    if (current === null) {
      // No file content available: show the two sides side by side.
      return (
        <div className="diff-preview">
          {readError ? <Banner tone="danger">{readError}</Banner> : null}
          {resolvedPath ? <div className="diff-path">{resolvedPath}</div> : null}
          <p className="muted small">Current file content is unavailable — showing the proposed replacement.</p>
          <div className="diff-side-label">Remove:</div>
          <pre className="file-content">{oldString}</pre>
          <div className="diff-side-label">Add:</div>
          <pre className="file-content">{newString}</pre>
        </div>
      )
    }
    if (!current.includes(oldString)) {
      return (
        <div className="diff-preview">
          {resolvedPath ? <div className="diff-path">{resolvedPath}</div> : null}
          <p className="empty-hint">
            The text to replace was not found in the current file — the file may already have
            changed. The proposal is shown below instead of a diff.
          </p>
          <div className="diff-side-label">Remove:</div>
          <pre className="file-content">{oldString}</pre>
          <div className="diff-side-label">Add:</div>
          <pre className="file-content">{newString}</pre>
        </div>
      )
    }
    const after = replaceAll
      ? current.split(oldString).join(newString)
      : current.replace(oldString, newString)
    return (
      <div className="diff-preview">
        {resolvedPath ? <div className="diff-path">{resolvedPath}</div> : null}
        <DiffView hunks={computeUnifiedDiff(current, after)} filePath={resolvedPath ?? 'file'} />
      </div>
    )
  }

  // write
  const content = stringField(args, 'content')
  if (content === null) return <pre>{JSON.stringify(args, null, 2)}</pre>
  if (loading) return <p className="empty-hint">Loading current file…</p>
  if (current === null) {
    return (
      <div className="diff-preview">
        {readError ? <Banner tone="danger">{readError}</Banner> : null}
        {resolvedPath ? <div className="diff-path">{resolvedPath}</div> : null}
        <p className="muted small">Current file content is unavailable — showing the proposed content.</p>
        <pre className="file-content">{content}</pre>
      </div>
    )
  }
  return (
    <div className="diff-preview">
      {resolvedPath ? <div className="diff-path">{resolvedPath}</div> : null}
      <DiffView hunks={computeUnifiedDiff(current, content)} filePath={resolvedPath ?? 'file'} />
    </div>
  )
}
