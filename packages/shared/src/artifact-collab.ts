/**
 * Shared types and pure helpers for real-time collaborative rich artifacts,
 * anchored inline comments, and `@ai` targeted patching.
 */
import type { RichArtifactKind } from './artifacts.js'
import { MAX_SHEET_COLUMNS, MAX_SHEET_ROWS, parseCsv } from './artifacts.js'
import { columnIndexToLabel, parseCellRef, serializeCsv } from './sheets.js'

export type ArtifactCommentAnchorKind = 'document_lines' | 'sheet_range' | 'model3d_point' | 'general'
export type ArtifactCommentStatus = 'open' | 'resolved'

export const ARTIFACT_COMMENT_ANCHOR_KINDS: readonly ArtifactCommentAnchorKind[] = [
  'document_lines',
  'sheet_range',
  'model3d_point',
  'general',
] as const

export const MAX_ARTIFACT_COMMENT_BODY_LENGTH = 8_000
export const MAX_ARTIFACT_COMMENT_QUOTE_LENGTH = 2_000
export const MAX_ARTIFACT_COMMENT_ANCHOR_REF_LENGTH = 120

/** One anchored inline comment (or threaded reply when `parentId` is set) on a rich artifact. */
export interface ArtifactComment {
  id: string
  orgId: string
  artifactId: string
  parentId?: string
  authorUserId: string
  authorName: string
  authorInitials: string
  anchorKind: ArtifactCommentAnchorKind
  anchorRef?: string
  anchorQuote?: string
  body: string
  status: ArtifactCommentStatus
  aiProposedContent?: string
  aiSummary?: string
  createdAt: string
  updatedAt: string
  resolvedAt?: string
}

/** Where a live collaborator's cursor or selection currently sits in an artifact. */
export type ArtifactPresenceCursor =
  | { kind: 'document'; startLine: number; endLine: number; quote?: string }
  | { kind: 'sheet'; row: number; col: number; endRow?: number; endCol?: number; ref?: string }
  | { kind: 'slides'; slideIndex: number }
  | { kind: 'app'; selector?: string }
  | { kind: 'svg'; target?: string }
  | { kind: 'chart'; series?: string }
  | { kind: 'model3d'; partId?: string; parameter?: string }

export type ArtifactAiEditMode = 'cells' | 'lines' | 'replace'

export interface ArtifactAiCellUpdate {
  row: number
  col: number
  value: string
}

/** Live collaborator presence entry broadcast over `GET /api/artifacts/:id/collab`. */
export interface ArtifactCollabPeer {
  clientId: string
  userId: string
  name: string
  initials: string
  status: 'viewing' | 'editing'
  cursor: ArtifactPresenceCursor | null
  canEdit: boolean
  /** True when this entry represents a live virtual AI co-editor session. */
  isAi?: boolean
  /** Concise status string describing what the AI co-editor is currently doing (e.g. "Editing B2:C2"). */
  activity?: string
}

/** Client → Server frames on `GET /api/artifacts/:id/collab`. */
export type ArtifactCollabClientFrame =
  | {
      type: 'presence'
      status?: 'viewing' | 'editing'
      cursor?: ArtifactPresenceCursor | null
    }
  | {
      type: 'cell.set'
      row: number
      col: number
      value: string
      ts: number
      clientId: string
    }
  | {
      type: 'doc.patch'
      baseRevision: number
      content: string
      clientId?: string
    }
  | { type: 'checkpoint' }
  | { type: 'ping' }

/** Server → Client frames on `GET /api/artifacts/:id/collab`. */
export type ArtifactCollabServerFrame =
  | {
      type: 'init'
      artifactId: string
      kind: RichArtifactKind
      revision: number
      persistedVersion: number
      content: string
      canEdit: boolean
      orgEditable: boolean
      clientId: string
      peers: ArtifactCollabPeer[]
    }
  | {
      type: 'presence'
      peers: ArtifactCollabPeer[]
    }
  | {
      type: 'cell.updated'
      row: number
      col: number
      value: string
      ts: number
      clientId: string
      userId?: string
      userName?: string
      revision: number
      isAi?: boolean
      checkpointVersion?: number
      summary?: string
    }
  | {
      type: 'doc.synced'
      revision: number
      content: string
      userId: string
      userName: string
      clientId?: string
      rebased?: boolean
      persistedVersion: number
      isAi?: boolean
      checkpointVersion?: number
      summary?: string
    }
  | {
      type: 'ai.edit'
      status: 'started' | 'applied' | 'conflict' | 'failed'
      aiClientId: string
      label: string
      activity?: string
      cursor?: ArtifactPresenceCursor | null
      checkpointVersion?: number | null
      appliedVersion?: number | null
      revision?: number
      summary?: string
      error?: string
    }
  | {
      type: 'doc.resync'
      revision: number
      content: string
      reason: 'conflict' | 'stale_revision' | 'external_version'
      persistedVersion: number
    }
  | {
      type: 'version.persisted'
      version: number
      revision: number
      updatedBy: string | null
      updatedAt: string
    }
  | {
      type: 'permissions'
      canEdit: boolean
      orgEditable: boolean
    }
  | {
      type: 'comment.event'
      action: 'created' | 'updated' | 'deleted' | 'ai_proposed' | 'applied'
      comment?: ArtifactComment
      commentId?: string
    }
  | {
      type: 'error'
      message: string
    }
  | { type: 'pong' }

/** Compute 1–2 uppercase initials from a user's display name (falling back to email). */
export function userInitials(name: string | null | undefined, email?: string | null): string {
  const cleaned = (name ?? '').trim()
  if (cleaned) {
    const parts = cleaned.split(/\s+/).filter(Boolean)
    if (parts.length >= 2) {
      return `${parts[0]!.charAt(0)}${parts[parts.length - 1]!.charAt(0)}`.toUpperCase()
    }
    return cleaned.slice(0, 2).toUpperCase()
  }
  const mail = (email ?? '').trim()
  if (mail) return mail.slice(0, 2).toUpperCase()
  return '??'
}

/** True when comment text addresses `@ai` or `@morehelm` as a standalone mention. */
export function commentMentionsAi(body: string): boolean {
  return /(?:^|[\s([{"'])@(?:ai|morehelm)(?=$|[\s.,!?;:)\]}"'])/i.test(body)
}

/** Parse a 1-based document line reference such as `L10` or `L10-L15` (or `L10-15`). */
export function parseDocumentLineRange(
  ref: string | null | undefined,
): { startLine: number; endLine: number } | null {
  if (!ref) return null
  const match = /^L([1-9]\d{0,5})(?:-L?([1-9]\d{0,5}))?$/i.exec(ref.trim())
  if (!match) return null
  const a = Number(match[1])
  const b = match[2] ? Number(match[2]) : a
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1) return null
  return { startLine: Math.min(a, b), endLine: Math.max(a, b) }
}

/** Parse an Excel-style cell or range reference such as `B2` or `B2:D6` into 0-based inclusive bounds within sheet limits. */
export function parseSheetRangeRef(
  ref: string | null | undefined,
): { startRow: number; startCol: number; endRow: number; endCol: number } | null {
  if (!ref) return null
  const trimmed = ref.trim()
  const parts = trimmed.split(':')
  if (parts.length < 1 || parts.length > 2) return null
  const start = parseCellRef(parts[0]!)
  if (!start) return null
  const end = parts.length === 2 ? parseCellRef(parts[1]!) : start
  if (!end) return null
  const startRow = Math.min(start.row, end.row)
  const startCol = Math.min(start.col, end.col)
  const endRow = Math.max(start.row, end.row)
  const endCol = Math.max(start.col, end.col)
  if (
    startRow < 0 ||
    startCol < 0 ||
    endRow >= MAX_SHEET_ROWS ||
    endCol >= MAX_SHEET_COLUMNS
  ) {
    return null
  }
  return { startRow, startCol, endRow, endCol }
}

/** Format 0-based inclusive sheet coordinates as `B2` or `B2:D6`. */
export function formatSheetRangeRef(
  startRow: number,
  startCol: number,
  endRow = startRow,
  endCol = startCol,
): string {
  const r0 = Math.min(startRow, endRow)
  const r1 = Math.max(startRow, endRow)
  const c0 = Math.min(startCol, endCol)
  const c1 = Math.max(startCol, endCol)
  const a = `${columnIndexToLabel(c0)}${r0 + 1}`
  if (r0 === r1 && c0 === c1) return a
  const b = `${columnIndexToLabel(c1)}${r1 + 1}`
  return `${a}:${b}`
}

/**
 * Extract only the anchored portion of an artifact (lines for documents/slides/apps,
 * or a CSV sub-grid for sheets) so `@ai` prompts stay tightly focused.
 */
export function extractAnchoredSlice(
  kind: RichArtifactKind,
  content: string,
  anchorKind: ArtifactCommentAnchorKind,
  anchorRef?: string,
): string {
  if (anchorKind === 'document_lines') {
    const range = parseDocumentLineRange(anchorRef)
    if (!range) return content
    const lines = content.split('\n')
    const startIdx = Math.max(0, Math.min(lines.length - 1, range.startLine - 1))
    const endIdx = Math.max(startIdx, Math.min(lines.length - 1, range.endLine - 1))
    return lines.slice(startIdx, endIdx + 1).join('\n')
  }
  if (anchorKind === 'sheet_range' && kind === 'sheet') {
    const range = parseSheetRangeRef(anchorRef)
    if (!range || range.endRow >= MAX_SHEET_ROWS || range.endCol >= MAX_SHEET_COLUMNS) {
      return content
    }
    try {
      const grid = parseCsv(content)
      const subRows: string[][] = []
      for (let r = range.startRow; r <= range.endRow; r += 1) {
        const row = grid[r] ?? []
        const slice: string[] = []
        for (let c = range.startCol; c <= range.endCol; c += 1) {
          slice.push(row[c] ?? '')
        }
        subRows.push(slice)
      }
      return serializeCsv(subRows)
    } catch {
      return content
    }
  }
  return content
}

/**
 * Splice an AI-generated replacement into ONLY the anchored lines or sheet range
 * of `content`, preserving every untouched line or cell verbatim.
 */
export function applyAnchoredReplacement(
  kind: RichArtifactKind,
  content: string,
  anchorKind: ArtifactCommentAnchorKind,
  anchorRef: string | undefined,
  replacement: string,
): string {
  if (anchorKind === 'document_lines') {
    const range = parseDocumentLineRange(anchorRef)
    if (!range) return replacement
    const lines = content.split('\n')
    const startIdx = Math.max(0, Math.min(lines.length, range.startLine - 1))
    const endIdx = Math.max(startIdx, Math.min(lines.length - 1, range.endLine - 1))
    const replacementLines = replacement.replace(/\r\n/g, '\n').split('\n')
    const next = [...lines.slice(0, startIdx), ...replacementLines, ...lines.slice(endIdx + 1)]
    return next.join('\n')
  }
  if (anchorKind === 'sheet_range' && kind === 'sheet') {
    const range = parseSheetRangeRef(anchorRef)
    if (!range) {
      if (anchorRef && anchorRef.trim()) {
        throw new Error(
          `sheet range "${anchorRef.trim()}" is invalid or exceeds ${MAX_SHEET_ROWS}x${MAX_SHEET_COLUMNS}`,
        )
      }
      return replacement
    }
    if (range.endRow >= MAX_SHEET_ROWS || range.endCol >= MAX_SHEET_COLUMNS) {
      throw new Error(`sheet range exceeds ${MAX_SHEET_ROWS}x${MAX_SHEET_COLUMNS}`)
    }
    const baseGrid = parseCsv(content)
    const patchGrid = parseCsv(replacement)
    const targetRows = Math.max(baseGrid.length, range.endRow + 1)
    const baseCols = baseGrid.reduce((max, row) => Math.max(max, row.length), 0)
    const targetCols = Math.max(baseCols, range.endCol + 1)
    const next: string[][] = Array.from({ length: targetRows }, (_, r) =>
      Array.from({ length: targetCols }, (_, c) => baseGrid[r]?.[c] ?? ''),
    )
    const expectedRows = range.endRow - range.startRow + 1
    const expectedCols = range.endCol - range.startCol + 1
    for (let dr = 0; dr < expectedRows; dr += 1) {
      const patchRow = patchGrid[dr]
      if (!patchRow) continue
      for (let dc = 0; dc < expectedCols; dc += 1) {
        if (dc < patchRow.length) {
          next[range.startRow + dr]![range.startCol + dc] = patchRow[dc] ?? ''
        }
      }
    }
    return serializeCsv(next)
  }
  return replacement
}

export interface ThreeWayMergeResult {
  merged: string
  rebased: boolean
  conflict: boolean
}

/**
 * Clean, deterministic line-level 3-way merge for optimistic document patches.
 *
 * Computes the single minimal changed span `(start, baseEnd, nextLines)` for
 * `current` vs `base` and `incoming` vs `base` in linear time. When the two
 * spans do not overlap in `base`, both edits are applied cleanly without data
 * loss; when they touch the same lines differently, reports `conflict: true` so
 * the caller triggers a clean resync instead of silently overwriting work.
 */
export function threeWayMergeLines(
  base: string,
  current: string,
  incoming: string,
): ThreeWayMergeResult {
  if (incoming === base) return { merged: current, rebased: false, conflict: false }
  if (current === base) return { merged: incoming, rebased: false, conflict: false }
  if (current === incoming) return { merged: current, rebased: false, conflict: false }

  const baseLines = base.split('\n')
  const currLines = current.split('\n')
  const incLines = incoming.split('\n')

  const currSpan = diffSpan(baseLines, currLines)
  const incSpan = diffSpan(baseLines, incLines)

  // Non-overlapping: incoming change strictly before current change.
  if (incSpan.baseEnd <= currSpan.baseStart) {
    const merged = [
      ...baseLines.slice(0, incSpan.baseStart),
      ...incSpan.inserted,
      ...baseLines.slice(incSpan.baseEnd, currSpan.baseStart),
      ...currSpan.inserted,
      ...baseLines.slice(currSpan.baseEnd),
    ].join('\n')
    return { merged, rebased: true, conflict: false }
  }

  // Non-overlapping: current change strictly before incoming change.
  if (currSpan.baseEnd <= incSpan.baseStart) {
    const merged = [
      ...baseLines.slice(0, currSpan.baseStart),
      ...currSpan.inserted,
      ...baseLines.slice(currSpan.baseEnd, incSpan.baseStart),
      ...incSpan.inserted,
      ...baseLines.slice(incSpan.baseEnd),
    ].join('\n')
    return { merged, rebased: true, conflict: false }
  }

  // Overlapping edits on the same line region: report conflict for clean resync.
  return { merged: current, rebased: false, conflict: true }
}

function diffSpan(
  base: readonly string[],
  next: readonly string[],
): { baseStart: number; baseEnd: number; inserted: string[] } {
  let prefix = 0
  const maxPrefix = Math.min(base.length, next.length)
  while (prefix < maxPrefix && base[prefix] === next[prefix]) {
    prefix += 1
  }
  let suffix = 0
  const maxSuffix = Math.min(base.length - prefix, next.length - prefix)
  while (
    suffix < maxSuffix &&
    base[base.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  return {
    baseStart: prefix,
    baseEnd: base.length - suffix,
    inserted: next.slice(prefix, next.length - suffix),
  }
}
