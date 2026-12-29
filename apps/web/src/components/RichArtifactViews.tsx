import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import {
  buildSheetXlsxBytes,
  columnIndexToLabel,
  evaluateSheetGrid,
  formatSheetRangeRef,
  parseCsv,
  parseModel3dManifest,
  serializeCsv,
  sheetGridWindow,
  splitSlides,
  type Model3dEdit,
} from '@morehelm/shared'
import { artifactBlobUrl, sharedArtifactBlobUrl } from '../api.js'
import {
  formatAiPeerActivity,
  formatPeerCursorBadge,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
} from '../artifact-collab-client.js'
import {
  addSheetToWorkbook,
  parseMultiSheetWorkbook,
  replaceSheetInWorkbook,
  serializeMultiSheetWorkbook,
  type MultiSheetWorkbook,
} from '../multi-sheet.js'
import {
  formatEngineLabel,
  formatModel3dBoundsMm,
  formatTriangleCount,
  type Model3dExportFormat,
  type Model3dPointAnchor,
} from '../model3d-helpers.js'
import { buildSandboxedArtifactDocument } from '../sandboxed-html.js'
import {
  ARTIFACT_VIEWPORT_PRESETS,
  buildFixArtifactErrorPrompt,
  buildVisualPinAgentPrompt,
  dispatchArtifactAskAgent,
  formatVisualPinAnchor,
  generateErrorChannelToken,
  parseArtifactRuntimeErrorMessage,
  resolveViewportFrameWidth,
  type ArtifactRuntimeError,
  type ArtifactViewportPreset,
  type VisualPinAnchor,
  type VisualPinMarker,
} from '../artifact-studio.js'
import {
  formatSlideAnchor,
  type SlideCommentAnchor,
} from '../chat-artifact-collab.js'
import '../styles/artifacts-studio.css'
import { MarkdownView } from './MarkdownView.js'
import {
  buildStandaloneAppHtml,
  downloadStandaloneAppHtml,
  slugifyAppFilename,
} from './OfflineDiagrams.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  EmptyState,
  Icon,
  Input,
  ListRow,
  SectionCard,
  StatusDot,
  Tag,
} from '../ui/index.js'

export type {
  Model3dExportFormat,
  Model3dPointAnchor,
  SlideCommentAnchor,
  VisualPinAnchor,
  VisualPinMarker,
}

const LazyModel3dViewer = lazy(() => import('./Model3dViewer.js'))

/**
 * Renderers for the rich artifact kinds (docs/artifacts.md): a
 * document reading view, a sheet grid, a slides deck, and a sandboxed
 * interactive HTML app. Shared by the chat artifacts panel (derived
 * artifacts) and the library (stored artifacts) so a kind renders
 * identically in both places. All rendering is from parsed text into
 * React elements — no HTML injection anywhere.
 */

export interface DocumentSelectionAnchor {
  anchorKind: 'document_lines'
  anchorRef: string
  anchorQuote: string
  startLine: number
  endLine: number
}

/** Map a selected text substring back to 1-based line numbers in Markdown source. */
function resolveSelectionLines(
  content: string,
  selectedText: string,
): { startLine: number; endLine: number } {
  const lines = content.split('\n')
  const trimmed = selectedText.trim()
  if (!trimmed || lines.length === 0) return { startLine: 1, endLine: Math.max(1, lines.length) }

  // Direct substring search first (handles code blocks & exact prose).
  const directIdx = content.indexOf(trimmed)
  if (directIdx >= 0) {
    const startLine = content.slice(0, directIdx).split('\n').length
    const spanLines = trimmed.split('\n').length
    const endLine = Math.min(lines.length, startLine + spanLines - 1)
    return { startLine, endLine }
  }

  // Fallback: match the first/last non-empty tokens of the selection against raw markdown lines
  // (handles stripped markdown syntax like `# `, `**`, `` ` ``).
  const parts = trimmed
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)
  const firstNeedle = (parts.slice(0, 4).join(' ') || trimmed.slice(0, 40)).toLowerCase()
  const lastNeedle = (parts.slice(-3).join(' ') || firstNeedle).toLowerCase()

  let startLine = 1
  for (let i = 0; i < lines.length; i += 1) {
    const plain = lines[i]!.replace(/[*_`#>[\]()]/g, '').toLowerCase()
    if (plain.includes(firstNeedle) || (parts[0] && plain.includes(parts[0].toLowerCase()))) {
      startLine = i + 1
      break
    }
  }
  let endLine = startLine
  for (let i = startLine - 1; i < lines.length; i += 1) {
    const plain = lines[i]!.replace(/[*_`#>[\]()]/g, '').toLowerCase()
    if (plain.includes(lastNeedle)) {
      endLine = i + 1
      break
    }
  }
  return { startLine, endLine: Math.max(startLine, endLine) }
}

export interface DocumentViewProps {
  content: string
  onRequestComment?: (anchor: DocumentSelectionAnchor) => void
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  remotePeers?: LiveArtifactCollabPeer[]
}

/** Document: markdown in a reading column with document typography and inline selection commenting. */
export function DocumentView({
  content,
  onRequestComment,
  onCursorChange,
  remotePeers = [],
}: DocumentViewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [selectionAnchor, setSelectionAnchor] = useState<DocumentSelectionAnchor | null>(null)

  useEffect(() => {
    setSelectionAnchor(null)
  }, [content])

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'document' || peer.status === 'editing',
      ),
    [remotePeers],
  )

  if (!content.trim()) return <EmptyState title="Empty document" description="This document is empty." />

  function captureSelection() {
    if (!onRequestComment && !onCursorChange) return
    const sel = window.getSelection()
    const root = containerRef.current
    if (!sel || !root || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionAnchor(null)
      return
    }
    const anchorNode = sel.anchorNode
    const focusNode = sel.focusNode
    if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) {
      return
    }
    const quote = sel.toString().trim()
    if (!quote) {
      setSelectionAnchor(null)
      return
    }
    const { startLine, endLine } = resolveSelectionLines(content, quote)
    const anchorRef = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
    const next: DocumentSelectionAnchor = {
      anchorKind: 'document_lines',
      anchorRef,
      anchorQuote: quote.slice(0, 400),
      startLine,
      endLine,
    }
    setSelectionAnchor(next)
    onCursorChange?.({
      kind: 'document',
      startLine,
      endLine,
      quote: quote.slice(0, 120),
    })
  }

  function handleDocumentClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onRequestComment && !onCursorChange) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target.closest('a, button, input, textarea, select, summary')) return
    const block = target.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th')
    const root = containerRef.current
    if (!block || !root || !root.contains(block)) return
    const quote = (block.textContent ?? '').trim()
    if (!quote) return
    const { startLine, endLine } = resolveSelectionLines(content, quote)
    const anchorRef = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
    const next: DocumentSelectionAnchor = {
      anchorKind: 'document_lines',
      anchorRef,
      anchorQuote: quote.slice(0, 400),
      startLine,
      endLine,
    }
    setSelectionAnchor(next)
    onCursorChange?.({
      kind: 'document',
      startLine,
      endLine,
      quote: quote.slice(0, 120),
    })
  }

  return (
    <div className="document-shell">
      {activePeers.length > 0 ? (
        <div className="artifact-view-peer-strip" role="status" aria-label="Active document collaborators">
          {activePeers.map((peer) => {
            if (peer.isAi) {
              return (
                <span key={peer.clientId} className="artifact-collab-ai-peer">
                  <Icon name="sparkles" size={13} />
                  <StatusDot state="working" size="sm" pulse />
                  <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
                </span>
              )
            }
            const loc = formatPeerCursorBadge(peer.cursor)
            return (
              <Tag key={peer.clientId} tone={peer.status === 'editing' ? 'accent' : 'neutral'}>
                {peer.name}
                {loc ? ` · ${loc}` : ` · ${peer.status}`}
              </Tag>
            )
          })}
        </div>
      ) : null}
      {onRequestComment && selectionAnchor ? (
        <div className="document-selection-bar" role="region" aria-label="Selected document lines">
          <Tag tone="accent">{selectionAnchor.anchorRef}</Tag>
          <span className="muted small document-selection-quote">
            “{selectionAnchor.anchorQuote.slice(0, 90)}
            {selectionAnchor.anchorQuote.length > 90 ? '…' : ''}”
          </span>
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              onRequestComment(selectionAnchor)
              setSelectionAnchor(null)
            }}
          >
            Comment / @ai
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelectionAnchor(null)}>
            Clear
          </Button>
        </div>
      ) : null}
      <div
        ref={containerRef}
        className="document-view"
        onMouseUp={captureSelection}
        onKeyUp={captureSelection}
        onClick={handleDocumentClick}
      >
        <MarkdownView source={content} />
      </div>
    </div>
  )
}

/** Rows/columns rendered at once; the note under the grid says when it is capped. */
export const SHEET_RENDER_ROW_CAP = 500
export const SHEET_RENDER_COLUMN_CAP = 50

const NUMERIC_CELL_RE = /^[+-]?\$?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?$/

export interface SheetRangeAnchor {
  anchorKind: 'sheet_range'
  anchorRef: string
  anchorQuote: string
}

export interface SheetGridProps {
  content: string
  /** Optional sheet title used for Excel (.xlsx) tab name and filename. */
  title?: string
  /** When true (and `onSave` is provided), cells can be edited directly with formulas and saved as a new version. */
  editable?: boolean
  onSave?: (nextCsv: string) => Promise<void>
  /** Optional server-backed `.xlsx` exporter (used for stored/shared library artifacts). */
  onExportXlsx?: () => Promise<void> | void
  /** Live collaboration cell-level LWW hook fired on every cell change. */
  onCellEdit?: (row: number, col: number, value: string) => void
  /** Called when the user clicks Comment / @ai on the currently selected cell or Shift-selected range. */
  onRequestComment?: (anchor: SheetRangeAnchor) => void
  /** Called when selection changes so live presence can broadcast the active cell/range. */
  onSelectionChange?: (cursor: LiveArtifactPresenceCursor) => void
  /** Remote collaborators currently connected to highlight their active cells. */
  remotePeers?: LiveArtifactCollabPeer[]
  /** Optional external range highlight (e.g. clicking an anchored comment badge). */
  highlightRange?: { startRow: number; startCol: number; endRow: number; endCol: number } | null
}

/**
 * Interactive spreadsheet view with Excel-style column/row headers, multi-sheet
 * tab switcher (`--- sheet: Name ---` / JSON workbook / single CSV), a safe
 * built-in formula engine (`=SUM`, `=AVERAGE`, `=IF`, `=MIN`, `=MAX`, cell
 * references & ranges), formula bar, sorting/filtering, Shift-click range
 * selection, live Team + AI co-editor cell presence, inline cell editing, and
 * native `.xlsx` formula export.
 */
export function SheetGrid({
  content,
  title,
  editable = false,
  onSave,
  onExportXlsx,
  onCellEdit,
  onRequestComment,
  onSelectionChange,
  remotePeers = [],
  highlightRange = null,
}: SheetGridProps) {
  const baseWorkbook = useMemo(
    () => parseMultiSheetWorkbook(content, title),
    [content, title],
  )
  const [draftWorkbook, setDraftWorkbook] = useState<MultiSheetWorkbook | null>(null)
  const [activeSheetIndex, setActiveSheetIndex] = useState(0)
  const [selected, setSelected] = useState<{ row: number; col: number }>({ row: 0, col: 0 })
  const [rangeEnd, setRangeEnd] = useState<{ row: number; col: number } | null>(null)
  const [editingCell, setEditingCell] = useState<{ row: number; col: number } | null>(null)
  const [filterText, setFilterText] = useState('')
  const [sortState, setSortState] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [exportingXlsx, setExportingXlsx] = useState(false)

  useEffect(() => {
    setDraftWorkbook(null)
    setSaveError('')
  }, [content])

  const activeWorkbook = draftWorkbook ?? baseWorkbook
  const clampedSheetIndex = Math.max(
    0,
    Math.min(activeSheetIndex, Math.max(0, activeWorkbook.sheets.length - 1)),
  )
  const activeSheet = activeWorkbook.sheets[clampedSheetIndex] ?? { name: title || 'Sheet 1', csv: '' }
  const isMultiSheet = activeWorkbook.sheets.length > 1

  const parsed = useMemo(() => {
    try {
      return { rows: parseCsv(activeSheet.csv), error: '' }
    } catch (err) {
      return { rows: [] as string[][], error: err instanceof Error ? err.message : 'Invalid CSV' }
    }
  }, [activeSheet.csv])

  useEffect(() => {
    if (!highlightRange) return
    setSelected({ row: highlightRange.startRow, col: highlightRange.startCol })
    setRangeEnd(
      highlightRange.startRow === highlightRange.endRow &&
        highlightRange.startCol === highlightRange.endCol
        ? null
        : { row: highlightRange.endRow, col: highlightRange.endCol },
    )
  }, [highlightRange])

  const activeRows = parsed.rows
  const dirty = draftWorkbook !== null

  const windowInfo = useMemo(
    () => sheetGridWindow(activeRows, SHEET_RENDER_COLUMN_CAP),
    [activeRows],
  )
  const colCount = Math.max(windowInfo.columnCount, activeRows.length > 0 ? 1 : 0)

  const evaluated = useMemo(
    () => evaluateSheetGrid(activeRows, colCount),
    [activeRows, colCount],
  )

  const { peerCellMap, aiPeerCellMap, aiPeers } = useMemo(() => {
    const humanMap = new Map<string, string[]>()
    const aiMap = new Map<string, string[]>()
    const activeAiPeers: LiveArtifactCollabPeer[] = []
    for (const peer of remotePeers) {
      if (peer.isAi) activeAiPeers.push(peer)
      if (peer.cursor?.kind !== 'sheet') continue
      if (
        peer.cursor.sheetIndex !== undefined &&
        peer.cursor.sheetIndex !== clampedSheetIndex
      ) {
        continue
      }
      const r0 = Math.max(0, Math.min(peer.cursor.row, peer.cursor.endRow ?? peer.cursor.row))
      const r1 = Math.max(r0, peer.cursor.endRow ?? peer.cursor.row)
      const c0 = Math.max(0, Math.min(peer.cursor.col, peer.cursor.endCol ?? peer.cursor.col))
      const c1 = Math.max(c0, peer.cursor.endCol ?? peer.cursor.col)
      const targetMap = peer.isAi ? aiMap : humanMap
      const label = peer.isAi ? formatAiPeerActivity(peer) : peer.name
      let cellsTagged = 0
      for (let r = r0; r <= r1 && cellsTagged < 400; r += 1) {
        for (let c = c0; c <= c1 && cellsTagged < 400; c += 1) {
          const key = `${r}:${c}`
          const list = targetMap.get(key) ?? []
          list.push(label)
          targetMap.set(key, list)
          cellsTagged += 1
        }
      }
    }
    return { peerCellMap: humanMap, aiPeerCellMap: aiMap, aiPeers: activeAiPeers }
  }, [remotePeers, clampedSheetIndex])

  if (parsed.error && !draftWorkbook) {
    return (
      <div className="sheet-grid-wrap">
        <Banner tone="danger">{parsed.error}</Banner>
        <pre className="artifacts-code">{content}</pre>
      </div>
    )
  }

  if (activeRows.length === 0) {
    return <EmptyState title="Empty sheet" description="This sheet is empty." />
  }

  const canEdit = Boolean(editable && (onSave || onCellEdit))

  function cloneGrid(): string[][] {
    return activeRows.map((row) =>
      Array.from({ length: colCount }, (_, c) => row[c] ?? ''),
    )
  }

  function applyNextSheetRows(nextRows: string[][]) {
    const nextCsv = serializeCsv(nextRows)
    setDraftWorkbook(replaceSheetInWorkbook(activeWorkbook, clampedSheetIndex, nextCsv))
    setSaveError('')
  }

  function selectCell(r: number, c: number, extendRange = false) {
    const nextAnchor = extendRange ? selected : { row: r, col: c }
    const nextEnd = extendRange ? { row: r, col: c } : null
    setSelected(nextAnchor)
    setRangeEnd(nextEnd)
    const endRow = nextEnd?.row ?? nextAnchor.row
    const endCol = nextEnd?.col ?? nextAnchor.col
    onSelectionChange?.({
      kind: 'sheet',
      row: Math.min(nextAnchor.row, endRow),
      col: Math.min(nextAnchor.col, endCol),
      endRow: Math.max(nextAnchor.row, endRow),
      endCol: Math.max(nextAnchor.col, endCol),
      ref: formatSheetRangeRef(nextAnchor.row, nextAnchor.col, endRow, endCol),
      ...(isMultiSheet
        ? { sheetIndex: clampedSheetIndex, sheetName: activeSheet.name }
        : {}),
    })
  }

  function updateCell(r: number, c: number, value: string) {
    if (!canEdit) return
    const next = cloneGrid()
    if (!next[r]) return
    next[r]![c] = value
    applyNextSheetRows(next)
    if (!isMultiSheet) {
      onCellEdit?.(r, c, value)
    }
  }

  function handleAddRow() {
    if (!canEdit) return
    const next = cloneGrid()
    next.push(Array.from({ length: Math.max(colCount, 1) }, () => ''))
    applyNextSheetRows(next)
    selectCell(next.length - 1, 0)
  }

  function handleAddColumn() {
    if (!canEdit || colCount >= SHEET_RENDER_COLUMN_CAP) return
    const next = cloneGrid().map((row, idx) => [
      ...row,
      idx === 0 ? `Column ${columnIndexToLabel(colCount)}` : '',
    ])
    applyNextSheetRows(next)
    selectCell(0, colCount)
  }

  function handleDeleteRow() {
    if (!canEdit || activeRows.length <= 1) return
    const targetRow = Math.min(selected.row, activeRows.length - 1)
    const next = cloneGrid().filter((_, idx) => idx !== targetRow)
    applyNextSheetRows(next)
    selectCell(Math.max(0, targetRow - 1), selected.col)
    setEditingCell(null)
  }

  function handleDeleteColumn() {
    if (!canEdit || colCount <= 1) return
    const targetCol = Math.min(selected.col, colCount - 1)
    const next = cloneGrid().map((row) => row.filter((_, idx) => idx !== targetCol))
    applyNextSheetRows(next)
    selectCell(selected.row, Math.max(0, targetCol - 1))
    setEditingCell(null)
  }

  function handleSwitchSheet(nextIdx: number) {
    setActiveSheetIndex(nextIdx)
    setSelected({ row: 0, col: 0 })
    setRangeEnd(null)
    setEditingCell(null)
    setSortState(null)
  }

  function handleAddSheetTab() {
    if (!canEdit) return
    const nextWb = addSheetToWorkbook(activeWorkbook)
    setDraftWorkbook(nextWb)
    handleSwitchSheet(nextWb.sheets.length - 1)
  }

  async function handleSaveSheet() {
    if (!onSave || !draftWorkbook || saving) return
    setSaving(true)
    setSaveError('')
    try {
      await onSave(serializeMultiSheetWorkbook(draftWorkbook))
      setDraftWorkbook(null)
      setEditingCell(null)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save sheet')
    } finally {
      setSaving(false)
    }
  }

  async function handleExportXlsx() {
    if (exportingXlsx) return
    setExportingXlsx(true)
    setSaveError('')
    try {
      if (onExportXlsx && !dirty) {
        await onExportXlsx()
        return
      }
      const csvSource = activeSheet.csv
      const bytes = buildSheetXlsxBytes(csvSource, activeSheet.name || title)
      const blobBytes = new Uint8Array(bytes.byteLength)
      blobBytes.set(bytes)
      const blob = new Blob([blobBytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })
      const slug =
        (title ?? 'sheet')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 40) || 'sheet'
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${slug}.xlsx`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to export Excel workbook')
    } finally {
      setExportingXlsx(false)
    }
  }

  function toggleSort(col: number) {
    setSortState((prev) => {
      if (!prev || prev.col !== col) return { col, dir: 'asc' }
      if (prev.dir === 'asc') return { col, dir: 'desc' }
      return null
    })
  }

  const normalizedFilter = filterText.trim().toLowerCase()
  const rowIndices = activeRows.map((_, idx) => idx)
  const headerIdx = rowIndices[0]
  let bodyIndices = rowIndices.slice(1)
  if (normalizedFilter) {
    bodyIndices = bodyIndices.filter((r) =>
      (evaluated[r] ?? []).some(
        (cell) =>
          cell.display.toLowerCase().includes(normalizedFilter) ||
          cell.raw.toLowerCase().includes(normalizedFilter),
      ),
    )
  }
  if (sortState) {
    const { col, dir } = sortState
    const sign = dir === 'asc' ? 1 : -1
    bodyIndices = [...bodyIndices].sort((a, b) => {
      const ca = evaluated[a]?.[col]
      const cb = evaluated[b]?.[col]
      if (ca?.numeric !== null && ca?.numeric !== undefined && cb?.numeric !== null && cb?.numeric !== undefined) {
        return (ca.numeric - cb.numeric) * sign
      }
      return (ca?.display ?? '').localeCompare(cb?.display ?? '') * sign
    })
  }
  const shownBodyIndices = bodyIndices.slice(0, SHEET_RENDER_ROW_CAP)
  const displayIndices =
    headerIdx !== undefined ? [headerIdx, ...shownBodyIndices] : shownBodyIndices
  const truncated =
    bodyIndices.length > shownBodyIndices.length || windowInfo.columnsTruncated

  const clampedRow = Math.min(selected.row, activeRows.length - 1)
  const clampedCol = Math.min(selected.col, Math.max(colCount - 1, 0))
  const clampedEndRow = Math.min(rangeEnd?.row ?? clampedRow, activeRows.length - 1)
  const clampedEndCol = Math.min(rangeEnd?.col ?? clampedCol, Math.max(colCount - 1, 0))
  const selR0 = Math.min(clampedRow, clampedEndRow)
  const selR1 = Math.max(clampedRow, clampedEndRow)
  const selC0 = Math.min(clampedCol, clampedEndCol)
  const selC1 = Math.max(clampedCol, clampedEndCol)

  const selectedCell = evaluated[clampedRow]?.[clampedCol]
  const selectedRef = formatSheetRangeRef(selR0, selC0, selR1, selC1)

  function handleCommentSelectedRange() {
    if (!onRequestComment) return
    const snippetRows: string[][] = []
    for (let r = selR0; r <= Math.min(selR1, selR0 + 8); r += 1) {
      const rowSlice: string[] = []
      for (let c = selC0; c <= Math.min(selC1, selC0 + 8); c += 1) {
        rowSlice.push(activeRows[r]?.[c] ?? '')
      }
      snippetRows.push(rowSlice)
    }
    onRequestComment({
      anchorKind: 'sheet_range',
      anchorRef: selectedRef,
      anchorQuote: serializeCsv(snippetRows).slice(0, 400),
    })
  }

  return (
    <div className="sheet-shell">
      {aiPeers.length > 0 ? (
        <div className="artifact-view-peer-strip" role="status" aria-label="AI co-editor activity on sheet">
          {aiPeers.map((peer) => (
            <span key={peer.clientId} className="artifact-collab-ai-peer">
              <Icon name="sparkles" size={13} />
              <StatusDot state="working" size="sm" pulse />
              <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div className="sheet-toolbar">
        <span className="sheet-cell-ref" aria-label="Selected cell or range" title="Shift+Click another cell to select a range">
          {selectedRef}
        </span>
        <input
          type="text"
          className="sheet-formula-input"
          aria-label={`Formula or value for ${selectedRef}`}
          value={selectedCell?.raw ?? ''}
          readOnly={!canEdit}
          placeholder="Value or formula (e.g. =SUM(B2:B10))"
          onChange={(e) => updateCell(clampedRow, clampedCol, e.target.value)}
        />
        {selectedCell?.isFormula ? (
          <span className="muted small sheet-eval-badge" title="Evaluated formula result">
            = {selectedCell.display}
          </span>
        ) : null}
        <input
          type="search"
          className="sheet-filter-input"
          aria-label="Filter sheet rows"
          placeholder="Filter rows…"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        {onRequestComment ? (
          <Button variant="secondary" size="sm" onClick={handleCommentSelectedRange}>
            Comment / @ai
          </Button>
        ) : null}
        <div className="sheet-toolbar-actions">
          {canEdit ? (
            <>
              <button type="button" className="ghost small" onClick={handleAddRow}>
                + Row
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={colCount >= SHEET_RENDER_COLUMN_CAP}
                onClick={handleAddColumn}
              >
                + Col
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={activeRows.length <= 1}
                onClick={handleDeleteRow}
              >
                Del row
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={colCount <= 1}
                onClick={handleDeleteColumn}
              >
                Del col
              </button>
              {dirty && onSave ? (
                <>
                  <button
                    type="button"
                    className="primary small"
                    disabled={saving}
                    onClick={() => void handleSaveSheet()}
                  >
                    {saving ? 'Saving…' : 'Save version'}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={saving}
                    onClick={() => {
                      setDraftWorkbook(null)
                      setEditingCell(null)
                      setSaveError('')
                    }}
                  >
                    Discard
                  </button>
                </>
              ) : null}
            </>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={exportingXlsx}
            onClick={() => void handleExportXlsx()}
          >
            <Icon name="download" size={14} />
            {exportingXlsx ? 'Exporting…' : 'Export Excel (.xlsx)'}
          </Button>
        </div>
      </div>

      {isMultiSheet || canEdit ? (
        <div className="studio-sheet-tabs" role="tablist" aria-label="Workbook sheets">
          {activeWorkbook.sheets.map((sheet, idx) => {
            const tabSelected = idx === clampedSheetIndex
            const peerOnTab = remotePeers.some(
              (p) => p.cursor?.kind === 'sheet' && p.cursor.sheetIndex === idx,
            )
            return (
              <button
                key={`${sheet.name}-${idx}`}
                type="button"
                role="tab"
                aria-selected={tabSelected}
                className={`studio-sheet-tab${tabSelected ? ' active' : ''}`}
                onClick={() => handleSwitchSheet(idx)}
              >
                <Icon name="grid" size={12} />
                <span>{sheet.name}</span>
                {peerOnTab ? <StatusDot state="working" size="sm" pulse /> : null}
              </button>
            )
          })}
          {canEdit ? (
            <button
              type="button"
              className="studio-sheet-tab-add"
              onClick={handleAddSheetTab}
              title="Add a new sheet tab to this workbook"
            >
              <Icon name="plus" size={12} />
              Sheet
            </button>
          ) : null}
        </div>
      ) : null}

      {saveError ? <Banner tone="danger">{saveError}</Banner> : null}

      <div className="sheet-grid-wrap">
        <table className="sheet-grid">
          <thead>
            <tr>
              <th className="sheet-corner" aria-label="Row number">
                #
              </th>
              {Array.from({ length: colCount }, (_, c) => {
                const label = columnIndexToLabel(c)
                const sortMark =
                  sortState?.col === c ? (sortState.dir === 'asc' ? ' ↑' : ' ↓') : ''
                return (
                  <th key={c} className="sheet-col-head">
                    <button
                      type="button"
                      className="sheet-col-sort"
                      onClick={() => toggleSort(c)}
                      title={`Sort by column ${label}`}
                    >
                      {label}
                      {sortMark}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {displayIndices.map((r) => {
              const evalRow = evaluated[r] ?? []
              const isHeaderRow = r === 0
              return (
                <tr key={r} className={isHeaderRow ? 'sheet-header-row' : undefined}>
                  <th scope="row" className="sheet-row-num">
                    {r + 1}
                  </th>
                  {Array.from({ length: colCount }, (_, c) => {
                    const cell = evalRow[c]
                    const isSelected = clampedRow === r && clampedCol === c
                    const isInRange =
                      (selR0 !== selR1 || selC0 !== selC1) &&
                      r >= selR0 &&
                      r <= selR1 &&
                      c >= selC0 &&
                      c <= selC1
                    const peerNames = peerCellMap.get(`${r}:${c}`)
                    const aiPeerLabels = aiPeerCellMap.get(`${r}:${c}`)
                    const isEditing =
                      canEdit && editingCell?.row === r && editingCell?.col === c
                    const display = cell?.display ?? ''
                    const isNumeric =
                      cell?.numeric !== null && cell?.numeric !== undefined
                        ? true
                        : NUMERIC_CELL_RE.test(display.trim())
                    const classes = [
                      isNumeric ? 'num' : '',
                      isSelected ? 'sheet-cell-selected' : '',
                      isInRange ? 'sheet-cell-in-range' : '',
                      peerNames ? 'sheet-cell-peer' : '',
                      aiPeerLabels ? 'sheet-cell-ai-peer' : '',
                      cell?.error ? 'sheet-cell-error' : '',
                      cell?.isFormula ? 'sheet-cell-formula' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')
                    const cellTitle = [
                      cell?.isFormula ? `${cell.raw} → ${display}` : '',
                      aiPeerLabels ? aiPeerLabels.join(', ') : '',
                      peerNames ? `Collaborator: ${peerNames.join(', ')}` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <td
                        key={c}
                        className={classes || undefined}
                        title={cellTitle || undefined}
                        onClick={(e) => selectCell(r, c, e.shiftKey)}
                        onDoubleClick={() => {
                          if (!canEdit) return
                          selectCell(r, c, false)
                          setEditingCell({ row: r, col: c })
                        }}
                      >
                        {isEditing ? (
                          <input
                            type="text"
                            className="sheet-cell-input"
                            autoFocus
                            value={cell?.raw ?? ''}
                            onChange={(e) => updateCell(r, c, e.target.value)}
                            onBlur={() => setEditingCell(null)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                setEditingCell(null)
                                selectCell(Math.min(r + 1, activeRows.length - 1), c)
                              } else if (e.key === 'Tab') {
                                e.preventDefault()
                                setEditingCell(null)
                                selectCell(r, Math.min(c + 1, colCount - 1))
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setEditingCell(null)
                              }
                            }}
                          />
                        ) : (
                          display
                        )}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
        {truncated ? (
          <p className="muted small sheet-note">
            Showing the first {shownBodyIndices.length} of {bodyIndices.length} rows
            {windowInfo.columnsTruncated
              ? ` and ${colCount} of ${windowInfo.totalColumns} columns`
              : ''}{' '}
            — download CSV or Excel (.xlsx) for the full sheet.
          </p>
        ) : null}
      </div>
    </div>
  )
}

export interface SlidesViewProps {
  content: string
  title?: string
  remotePeers?: LiveArtifactCollabPeer[]
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  onRequestComment?: (anchor: SlideCommentAnchor) => void
  jumpToSlideIndex?: number | null
  jumpToSlideNonce?: number
}

/** Slides: one slide at a time, prev/next + position, live collaborator presence, inline slide commenting, arrow keys when focused. */
export function SlidesView({
  content,
  title,
  remotePeers = [],
  onCursorChange,
  onRequestComment,
  jumpToSlideIndex = null,
  jumpToSlideNonce = 0,
}: SlidesViewProps) {
  const slides = useMemo(() => splitSlides(content), [content])
  const [index, setIndex] = useState(0)
  const deckRef = useRef<HTMLDivElement>(null)
  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const current = Math.min(index, Math.max(slides.length - 1, 0))

  useEffect(() => {
    setIndex(0)
  }, [content])

  useEffect(() => {
    if (jumpToSlideIndex === null || jumpToSlideIndex === undefined) return
    if (jumpToSlideIndex < 0 || jumpToSlideIndex >= slides.length) return
    setIndex(jumpToSlideIndex)
  }, [jumpToSlideIndex, jumpToSlideNonce, slides.length])

  useEffect(() => {
    if (slides.length === 0) return
    onCursorChangeRef.current?.({ kind: 'slides', slideIndex: current })
  }, [current, slides.length])

  const activePeers = useMemo(
    () =>
      remotePeers.filter(
        (peer) => Boolean(peer.isAi) || peer.cursor?.kind === 'slides' || peer.status === 'editing',
      ),
    [remotePeers],
  )

  // Arrow keys are scoped to the deck that has focus: the deck root is
  // focusable and this handler only sees keydowns from inside it, so
  // with two decks mounted the unfocused one no longer advances in
  // lockstep (a window-level listener once moved every mounted deck).
  const onKeyDown = (event: ReactKeyboardEvent) => {
    // Never steal arrows from text entry (the edit box, chat input…).
    const target = event.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    if (event.key === 'ArrowRight') setIndex((i) => Math.min(i + 1, slides.length - 1))
    if (event.key === 'ArrowLeft') setIndex((i) => Math.max(i - 1, 0))
  }

  if (slides.length === 0) return <EmptyState title="No slides" description="This deck has no slides." />
  return (
    <div className="slides-deck" ref={deckRef} tabIndex={0} onKeyDown={onKeyDown}>
      {activePeers.length > 0 ? (
        <div className="slides-peer-strip" role="status" aria-label="Active slide collaborators">
          {activePeers.map((peer) => {
            const peerSlide =
              peer.cursor?.kind === 'slides' ? peer.cursor.slideIndex : undefined
            if (peer.isAi) {
              return (
                <span key={peer.clientId} className="artifact-collab-ai-peer">
                  <Icon name="sparkles" size={13} />
                  <StatusDot state="working" size="sm" pulse />
                  <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
                </span>
              )
            }
            if (peerSlide !== undefined && peerSlide >= 0 && peerSlide < slides.length && peerSlide !== current) {
              return (
                <button
                  key={peer.clientId}
                  type="button"
                  className="slides-peer-jump"
                  onClick={() => setIndex(peerSlide)}
                  title={`Jump to ${peer.name} on Slide ${peerSlide + 1}`}
                >
                  <span>{peer.name}</span>
                  <span>· Slide {peerSlide + 1}</span>
                </button>
              )
            }
            return (
              <Tag key={peer.clientId} tone={peer.status === 'editing' ? 'accent' : 'neutral'}>
                {peer.name}
                {peerSlide !== undefined ? ` · Slide ${peerSlide + 1}` : ''}
              </Tag>
            )
          })}
        </div>
      ) : null}
      <div className="slides-stage" onClick={() => deckRef.current?.focus()}>
        <div className="slides-slide">
          <MarkdownView source={slides[current]!} />
        </div>
      </div>
      <div className="slides-nav">
        <button
          type="button"
          className="ghost small"
          disabled={current === 0}
          onClick={() => setIndex(current - 1)}
        >
          ← Prev
        </button>
        <span className="muted small">
          Slide {current + 1} of {slides.length}
        </span>
        {onRequestComment ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              onRequestComment(
                formatSlideAnchor({
                  slideIndex: current,
                  slideMarkdown: slides[current] ?? '',
                  title,
                }),
              )
            }
          >
            <Icon name="message" size={13} />
            Comment / @ai
          </Button>
        ) : null}
        <button
          type="button"
          className="ghost small"
          disabled={current >= slides.length - 1}
          onClick={() => setIndex(current + 1)}
        >
          Next →
        </button>
      </div>
    </div>
  )
}

export interface InteractiveAppViewProps {
  content: string
  title?: string
  onAskAgent?: (prompt: string) => void
  onRequestComment?: (anchor: VisualPinAnchor) => void
  externalPins?: readonly VisualPinMarker[]
  highlightPinRef?: string | null
  remotePeers?: LiveArtifactCollabPeer[]
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
}

/**
 * Interactive HTML app artifact: rendered in a sandboxed
 * iframe with `allow-scripts` only (opaque origin — no hub cookies, DOM, or
 * storage access) plus a strict injected CSP, a wrapper document whose
 * `frame-src 'none'` stops the artifact navigating its own frame away
 * (#61, see sandboxed-html.ts), and an explicit click-to-run gate so
 * untrusted streamed or org-shared HTML never auto-executes on render.
 *
 * Wave 7 Studio capabilities:
 * - Responsive viewport framing (`Desktop | Tablet | Phone`)
 * - 1-click Pop-out standalone offline window + Install as app dialog
 * - Nonce-scoped sandbox console/runtime error capture + "Fix error with agent"
 * - Toggleable click-to-pin visual comments `(x%, y%)` with `@agent` handoff
 */
export function InteractiveAppView({
  content,
  title,
  onAskAgent,
  onRequestComment,
  externalPins = [],
  highlightPinRef = null,
  remotePeers = [],
  onCursorChange,
}: InteractiveAppViewProps) {
  const [running, setRunning] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [errorToken, setErrorToken] = useState(() => generateErrorChannelToken())
  const [runtimeErrors, setRuntimeErrors] = useState<ArtifactRuntimeError[]>([])
  const [errorsExpanded, setErrorsExpanded] = useState(false)
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [pinMode, setPinMode] = useState(false)
  const [localPins, setLocalPins] = useState<VisualPinMarker[]>([])
  const [activePin, setActivePin] = useState<VisualPinMarker | null>(null)
  const [pinNote, setPinNote] = useState('')
  const [agentNotice, setAgentNotice] = useState('')
  const [installOpen, setInstallOpen] = useState(false)
  const [copiedHtml, setCopiedHtml] = useState(false)

  const wrappedContent = useMemo(
    () => buildSandboxedArtifactDocument(content, { errorChannelToken: errorToken }),
    [content, errorToken],
  )

  useEffect(() => {
    setRunning(false)
    setRuntimeErrors([])
    setErrorsExpanded(false)
    setLocalPins([])
    setActivePin(null)
    setPinNote('')
    setAgentNotice('')
  }, [content])

  // Listen strictly to opaque-origin (`null`) sandbox messages matching our per-run nonce.
  useEffect(() => {
    if (!running || typeof window === 'undefined') return
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== 'null') return
      const parsed = parseArtifactRuntimeErrorMessage(event.data, errorToken)
      if (!parsed) return
      setRuntimeErrors((prev) => {
        const duplicate =
          prev.length > 0 &&
          prev[prev.length - 1]!.message === parsed.message &&
          prev[prev.length - 1]!.line === parsed.line
        if (duplicate) return prev
        return [...prev.slice(-19), parsed]
      })
    }
    window.addEventListener('message', handleMessage)
    return () => window.removeEventListener('message', handleMessage)
  }, [running, errorToken])

  const allPins = useMemo(() => {
    const merged: VisualPinMarker[] = []
    let counter = 1
    for (const ext of externalPins) {
      merged.push({ ...ext, number: counter++ })
    }
    for (const local of localPins) {
      merged.push({ ...local, number: counter++ })
    }
    return merged
  }, [externalPins, localPins])

  useEffect(() => {
    if (!highlightPinRef) return
    const match = allPins.find((p) => p.anchorRef === highlightPinRef)
    if (match) setActivePin(match)
  }, [highlightPinRef, allPins])

  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const activePinRefStr = activePin?.anchorRef ?? null
  useEffect(() => {
    onCursorChangeRef.current?.(
      activePinRefStr ? { kind: 'app', pinRef: activePinRefStr } : { kind: 'app' },
    )
  }, [activePinRefStr])

  const activeAppPeers = useMemo(
    () => remotePeers.filter((peer) => Boolean(peer.isAi) || peer.status === 'editing'),
    [remotePeers],
  )

  if (!content.trim()) {
    return <EmptyState title="Empty app" description="This interactive app is empty." />
  }

  const appTitle = title?.trim() || 'Interactive App'
  const filename = slugifyAppFilename(appTitle)
  const vpFrame = resolveViewportFrameWidth(viewport)

  function startOrReloadPreview() {
    setErrorToken(generateErrorChannelToken())
    setRuntimeErrors([])
    setErrorsExpanded(false)
    setAgentNotice('')
    setReloadNonce((n) => n + 1)
    setRunning(true)
  }

  function handlePopOut() {
    if (typeof window === 'undefined' || typeof URL === 'undefined') return
    // Security: NEVER open raw artifact HTML directly in a same-origin `blob:` tab.
    // Wrap via `buildSandboxedArtifactDocument` so the outer blob doc runs ZERO
    // scripts (`frame-src 'none'`) and the inner artifact runs in an opaque `null`
    // origin (`sandbox="allow-scripts"` + strict CSP + guard).
    const sandboxed = buildSandboxedArtifactDocument(content)
    const blob = new Blob([sandboxed], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  async function handleCopyStandalone() {
    try {
      await navigator.clipboard.writeText(buildStandaloneAppHtml(content, appTitle))
      setCopiedHtml(true)
      setTimeout(() => setCopiedHtml(false), 2000)
    } catch {
      // clipboard unavailable
    }
  }

  async function handleFixErrorWithAgent() {
    if (runtimeErrors.length === 0) return
    const prompt = buildFixArtifactErrorPrompt({
      title: appTitle,
      kind: 'interactive HTML app',
      errors: runtimeErrors,
    })
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setAgentNotice(
      status === 'sent'
        ? 'Error details added to chat.'
        : status === 'copied'
          ? 'Fix prompt copied — paste into chat.'
          : 'Fix prompt prepared for chat.',
    )
  }

  function handleStageClick(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const xPercent = ((event.clientX - rect.left) / rect.width) * 100
    const yPercent = ((event.clientY - rect.top) / rect.height) * 100
    const anchor = formatVisualPinAnchor({
      xPercent,
      yPercent,
      viewport,
      title: appTitle,
    })
    const marker: VisualPinMarker = {
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      number: allPins.length + 1,
      xPercent: anchor.xPercent,
      yPercent: anchor.yPercent,
      anchorRef: anchor.anchorRef,
      viewport,
    }
    setLocalPins((prev) => [...prev, marker])
    setActivePin(marker)
    setPinNote('')
    setAgentNotice('')
  }

  async function handleAskAgentForPin() {
    if (!activePin) return
    const prompt = buildVisualPinAgentPrompt({
      title: appTitle,
      anchorRef: activePin.anchorRef,
      viewport: activePin.viewport ?? viewport,
      note: pinNote,
    })
    const updatedNote = pinNote.trim()
    if (updatedNote) {
      setLocalPins((prev) =>
        prev.map((p) => (p.id === activePin.id ? { ...p, note: updatedNote } : p)),
      )
    }
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setAgentNotice(
      status === 'sent'
        ? 'Pinned feedback sent to chat.'
        : status === 'copied'
          ? 'Pinned prompt copied — paste into chat.'
          : 'Pinned prompt ready for chat.',
    )
    setPinNote('')
  }

  function handleSendPinToComments() {
    if (!activePin || !onRequestComment) return
    const anchor = formatVisualPinAnchor({
      xPercent: activePin.xPercent,
      yPercent: activePin.yPercent,
      viewport: activePin.viewport ?? viewport,
      title: appTitle,
    })
    onRequestComment(anchor)
    setPinMode(false)
  }

  return (
    <div className="interactive-app-view">
      {activeAppPeers.length > 0 ? (
        <div className="artifact-view-peer-strip" role="status" aria-label="Active app collaborators">
          {activeAppPeers.map((peer) =>
            peer.isAi ? (
              <span key={peer.clientId} className="artifact-collab-ai-peer">
                <Icon name="sparkles" size={13} />
                <StatusDot state="working" size="sm" pulse />
                <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
              </span>
            ) : (
              <Tag key={peer.clientId} tone="accent">
                {peer.name} · {peer.status}
              </Tag>
            ),
          )}
        </div>
      ) : null}
      <div className="small interactive-app-toolbar">
        <div className="studio-segmented" role="group" aria-label="Preview viewport size">
          {ARTIFACT_VIEWPORT_PRESETS.map((preset) => (
            <button
              key={preset.preset}
              type="button"
              className={`studio-segmented-btn${viewport === preset.preset ? ' active' : ''}`}
              aria-pressed={viewport === preset.preset}
              onClick={() => setViewport(preset.preset)}
              title={`${preset.label} (${preset.widthLabel})`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <Button
          variant={pinMode ? 'tonal' : 'ghost'}
          size="sm"
          aria-pressed={pinMode}
          onClick={() => setPinMode((prev) => !prev)}
          title="Click anywhere on the preview to drop a numbered visual comment pin"
        >
          <Icon name="message" size={14} />
          {pinMode ? 'Pinning' : 'Pin comment'}
        </Button>

        <span className="spacer" />

        <Button
          variant="ghost"
          size="sm"
          onClick={handlePopOut}
          title="Open standalone offline copy in a new window"
        >
          <Icon name="external-link" size={14} />
          Pop out
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setInstallOpen(true)}>
          Install as app
        </Button>
        {running ? (
          <>
            <Button variant="ghost" size="sm" onClick={startOrReloadPreview}>
              <Icon name="refresh" size={14} />
              Reload
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setRunning(false)}>
              Stop
            </Button>
          </>
        ) : (
          <Button variant="primary" size="sm" onClick={startOrReloadPreview}>
            <Icon name="play" size={14} />
            Run interactive preview
          </Button>
        )}
      </div>

      {runtimeErrors.length > 0 ? (
        <div className="studio-error-strip" role="alert">
          <div className="studio-error-head">
            <Icon name="alert-circle" size={15} />
            <Tag tone="danger">
              {runtimeErrors.length} {runtimeErrors.length === 1 ? 'runtime error' : 'runtime errors'}
            </Tag>
            <span className="studio-error-summary" title={runtimeErrors[runtimeErrors.length - 1]!.message}>
              {runtimeErrors[runtimeErrors.length - 1]!.message}
            </span>
            <ButtonGroup align="end">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setErrorsExpanded((prev) => !prev)}
                aria-expanded={errorsExpanded}
              >
                {errorsExpanded ? 'Hide log' : 'Details'}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setRuntimeErrors([])}>
                Clear
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleFixErrorWithAgent()}
              >
                <Icon name="sparkles" size={14} />
                Fix error with agent
              </Button>
            </ButtonGroup>
          </div>
          {errorsExpanded ? (
            <ul className="studio-error-list" aria-label="Captured preview console errors">
              {runtimeErrors.map((err, idx) => (
                <li key={`${err.timestamp}-${idx}`} className="studio-error-item">
                  <span>
                    [{err.source}] {err.message}
                    {err.line !== undefined
                      ? ` (line ${err.line}${err.col !== undefined ? `, col ${err.col}` : ''})`
                      : ''}
                  </span>
                  {err.stack ? <pre className="studio-error-stack">{err.stack}</pre> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {agentNotice ? (
        <Banner tone="ok" role="status">
          {agentNotice}
        </Banner>
      ) : null}

      {pinMode ? (
        <Banner tone="accent" role="status">
          Click anywhere on the preview to place a numbered pin, then comment or ask the agent to update that area.
        </Banner>
      ) : null}

      {activePin ? (
        <div className="artifact-pin-composer" role="region" aria-label="Visual pin comment">
          <div className="artifact-pin-composer-head">
            <Tag tone="accent">
              Pin #{activePin.number} · {activePin.xPercent.toFixed(1)}%, {activePin.yPercent.toFixed(1)}%
            </Tag>
            <Tag tone="neutral">{vpFrame.label} ({vpFrame.widthLabel})</Tag>
            {activePin.note ? <span className="muted small">“{activePin.note}”</span> : null}
            <span className="spacer" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLocalPins((prev) => prev.filter((p) => p.id !== activePin.id))
                setActivePin(null)
              }}
            >
              Remove
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setActivePin(null)}>
              Done
            </Button>
          </div>
          <div className="artifact-pin-composer-row">
            <Input
              className="artifact-pin-input"
              aria-label="Feedback for pinned point"
              placeholder="Describe what to change here (e.g. tighten spacing or boost contrast)…"
              value={pinNote}
              onChange={(e) => setPinNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && pinNote.trim()) {
                  e.preventDefault()
                  void handleAskAgentForPin()
                }
              }}
            />
            {onRequestComment ? (
              <Button variant="secondary" size="sm" onClick={handleSendPinToComments}>
                Add to comments
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              disabled={!pinNote.trim()}
              onClick={() => void handleAskAgentForPin()}
            >
              <Icon name="sparkles" size={14} />
              Ask agent
            </Button>
          </div>
        </div>
      ) : null}

      {running ? (
        <div
          className={
            viewport === 'desktop'
              ? 'studio-viewport-stage studio-viewport-stage-full'
              : 'studio-viewport-stage'
          }
        >
          <div className="studio-viewport-canvas" style={{ width: vpFrame.width }}>
            {viewport !== 'desktop' ? (
              <div className="studio-viewport-ruler">
                <span>
                  {vpFrame.label} preview · {vpFrame.widthLabel}
                </span>
                <span>Isolated sandbox</span>
              </div>
            ) : null}
            <div className="studio-viewport-frame-wrap">
              <iframe
                key={reloadNonce}
                className="artifacts-frame interactive-app-iframe"
                title={title ? `Interactive app: ${title}` : 'Interactive app artifact'}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={wrappedContent}
              />
              {pinMode ? (
                <button
                  type="button"
                  className="studio-pin-capture"
                  aria-label="Click preview to place a visual comment pin"
                  onClick={handleStageClick}
                />
              ) : null}
              {allPins.length > 0 ? (
                <div className="studio-pin-layer" aria-label="Visual comment pins">
                  {allPins.map((pin) => {
                    const isSelected = activePin?.id === pin.id || highlightPinRef === pin.anchorRef
                    return (
                      <button
                        key={pin.id}
                        type="button"
                        className={`artifact-pin-badge${isSelected ? ' active' : ''}`}
                        style={{ left: `${pin.xPercent}%`, top: `${pin.yPercent}%` }}
                        aria-label={`Pin ${pin.number} at ${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%`}
                        title={pin.note || `Pin #${pin.number} (${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%)`}
                        onClick={() => {
                          setActivePin(pin)
                          setPinNote(pin.note ?? '')
                        }}
                      >
                        {pin.number}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <div className="interactive-app-paused">
          <p className="muted small interactive-app-paused-copy">
            Sandboxed preview is paused until you run it. Scripts run in an isolated origin with
            network loads, navigation, prerender, and WebRTC blocked — avoid typing secrets into
            untrusted artifacts.
          </p>
          <ButtonGroup>
            <Button variant="primary" size="sm" onClick={startOrReloadPreview}>
              <Icon name="play" size={14} />
              Run interactive preview
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => downloadStandaloneAppHtml(content, appTitle)}
            >
              <Icon name="download" size={14} />
              Download offline (.html)
            </Button>
          </ButtonGroup>
        </div>
      )}

      <Dialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        title={`Install “${appTitle}” as standalone app`}
        description="Package this artifact as a self-contained offline HTML app with embedded icon and manifest — zero external CDNs or hub cookies."
        size="md"
        footer={
          <ButtonGroup>
            <Button
              variant="primary"
              onClick={() => downloadStandaloneAppHtml(content, appTitle)}
            >
              Download {filename}
            </Button>
            <Button variant="secondary" onClick={() => void handleCopyStandalone()}>
              {copiedHtml ? 'Copied HTML' : 'Copy standalone HTML'}
            </Button>
            <Button variant="ghost" onClick={() => setInstallOpen(false)}>
              Close
            </Button>
          </ButtonGroup>
        }
      >
        <div className="install-app-dialog">
          <div className="install-app-meta">
            <Tag tone="ok">100% offline</Tag>
            <Tag tone="neutral">Isolated from hub session</Tag>
            <Tag tone="neutral">{filename}</Tag>
          </div>
          <ol className="install-app-steps">
            <li>
              Click <strong>Download {filename}</strong> to save a single self-contained HTML file
              with an embedded viewport, SVG app icon, and offline manifest.
            </li>
            <li>
              Double-click the downloaded file to launch it in your browser outside MoreHelm&apos;s
              origin (works offline with no server required).
            </li>
            <li>
              Pin or install it as a desktop app via your browser menu (<strong>Add to Dock</strong>{' '}
              on macOS Safari, or <strong>Save and share → Create shortcut / Install page as app</strong>{' '}
              in Chromium/Edge).
            </li>
          </ol>
        </div>
      </Dialog>
    </div>
  )
}

export interface Model3dViewProps {
  artifactId?: string
  shareToken?: string
  version?: number
  content: string
  editable?: boolean
  rebuilding?: boolean
  highlightAnchor?: string | null
  highlightAnchorNonce?: number
  onRebuild?: (params: Record<string, number>) => Promise<void>
  onRequestComment?: (anchor: Model3dPointAnchor) => void
  onExportFormat?: (fmt: Model3dExportFormat) => void
  immersive?: boolean
  compare?: { glbUrl: string; label: string; changes: string[] } | null
  onSelectPart?: (part: { label: string; size: string | null } | null) => void
  onSaveEdits?: (edits: Model3dEdit[]) => Promise<void>
  onUnsavedChange?: (unsaved: boolean) => void
  onAsk?: (text: string) => void
}

/**
 * Interactive 3D CAD / mesh artifact viewer (docs/artifacts.md): lazy-loads
 * the 100% offline bundled Three.js viewport so `three` stays in its own Vite
 * chunk until a `model3d` artifact is opened.
 */
export function Model3dView({
  artifactId,
  shareToken,
  version,
  content,
  editable = false,
  rebuilding = false,
  highlightAnchor = null,
  highlightAnchorNonce,
  onRebuild,
  onRequestComment,
  onExportFormat,
  immersive,
  compare,
  onSelectPart,
  onSaveEdits,
  onUnsavedChange,
  onAsk,
}: Model3dViewProps) {
  const manifest = useMemo(() => parseModel3dManifest(content), [content])

  if (!content.trim()) {
    return (
      <EmptyState
        title="Empty 3D model"
        description="This 3D model artifact does not contain geometry metadata yet."
      />
    )
  }

  if (!manifest) {
    return (
      <div className="model3d-invalid">
        <Banner tone="danger">
          Invalid 3D model manifest — expected a valid morehelm.model3d.v1 JSON payload.
        </Banner>
        <pre className="artifacts-code">{content}</pre>
      </div>
    )
  }

  // Raw ```model3d message fences are not backed by stored binary blobs: render
  // a clean read-only manifest summary instead of mounting WebGL with a broken Retry button.
  if (!artifactId && !shareToken) {
    const boundsLabel = formatModel3dBoundsMm(manifest.geometry.boundsMm)
    const trianglesLabel = formatTriangleCount(manifest.geometry.triangleCount)
    const engineLabel = formatEngineLabel(manifest.source.engine)
    const parts = manifest.geometry.parts ?? []
    const parameters = manifest.source.parameters ?? []
    return (
      <SectionCard
        title={manifest.title || '3D Model manifest'}
        description="Read-only inline 3D model manifest summary."
        layer="02"
      >
        <div className="interactive-app-toolbar">
          <Tag tone="accent">{engineLabel}</Tag>
          {boundsLabel ? <Tag tone="neutral">{boundsLabel}</Tag> : null}
          {trianglesLabel ? <Tag tone="neutral">{trianglesLabel}</Tag> : null}
          {parts.length > 0 ? <Tag tone="neutral">{parts.length} parts</Tag> : null}
          {parameters.length > 0 ? <Tag tone="neutral">{parameters.length} parameters</Tag> : null}
        </div>
        <Banner tone="warn">
          Interactive 3D geometry is only rendered for stored 3D artifacts created via{' '}
          <code>morehelm-cad</code> or imported into the Artifacts library. This inline message
          block contains manifest metadata only.
        </Banner>
        {parts.length > 0 ? (
          <div className="stack">
            <span className="muted small">Parts ({parts.length})</span>
            <div className="model3d-invalid">
              {parts.map((part) => {
                const partDim = formatModel3dBoundsMm(part.boundsMm)
                return (
                  <ListRow
                    key={part.id}
                    trailing={partDim ? <Tag tone="neutral">{partDim}</Tag> : undefined}
                  >
                    <span>{part.name}</span>
                  </ListRow>
                )
              })}
            </div>
          </div>
        ) : null}
      </SectionCard>
    )
  }

  const glbUrl = shareToken
    ? sharedArtifactBlobUrl(shareToken, manifest.geometry.glbBlobId, version)
    : artifactId
      ? artifactBlobUrl(artifactId, manifest.geometry.glbBlobId, version)
      : ''
  const previewBlobId = manifest.previewPngBlobIds?.[0]
  const previewImageUrl = previewBlobId
    ? shareToken
      ? sharedArtifactBlobUrl(shareToken, previewBlobId, version)
      : artifactId
        ? artifactBlobUrl(artifactId, previewBlobId, version)
        : null
    : null

  return (
    <Suspense
      fallback={
        <div className="model3d-loading" role="status">
          Loading 3D viewer…
        </div>
      }
    >
      <LazyModel3dViewer
        manifest={manifest}
        glbUrl={glbUrl}
        immersive={immersive}
        compare={compare}
        onSelectPart={onSelectPart}
        // Hand edits are added to the model's script, so an uploaded mesh cannot take them.
        onSaveEdits={manifest.source.engine === 'build123d' && manifest.source.script ? onSaveEdits : undefined}
        onUnsavedChange={onUnsavedChange}
        onAsk={onAsk}
        viewKey={artifactId ?? shareToken}
        previewImageUrl={previewImageUrl}
        editable={editable}
        rebuilding={rebuilding}
        highlightAnchor={highlightAnchor}
        highlightAnchorNonce={highlightAnchorNonce}
        onRebuild={onRebuild}
        onRequestComment={onRequestComment}
        onExportFormat={onExportFormat}
      />
    </Suspense>
  )
}
