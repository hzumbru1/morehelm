import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  buildSheetXlsxBytes,
  columnIndexToLabel,
  evaluateSheetGrid,
  parseCsv,
  serializeCsv,
  sheetGridWindow,
  splitSlides,
} from '@overseeker/shared'
import { buildSandboxedArtifactDocument } from '../sandboxed-html.js'
import { MarkdownView } from './MarkdownView.js'
import { Banner, EmptyState } from '../ui/index.js'

/**
 * Renderers for the rich artifact kinds (docs/artifacts.md): a
 * document reading view, a sheet grid, and a slides deck. Shared by
 * the chat artifacts panel (derived artifacts) and the library
 * (stored artifacts) so a kind renders identically in both places.
 * All rendering is from parsed text into React elements — no HTML
 * injection anywhere.
 */

/** Document: markdown in a reading column with document typography. */
export function DocumentView({ content }: { content: string }) {
  // Like the sheet/deck empty hints: an empty document (only possible
  // for a message-derived artifact — stored documents are never
  // empty) must not render as a blank page that looks stored.
  if (!content.trim()) return <EmptyState title="Empty document" description="This document is empty." />
  return (
    <div className="document-view">
      <MarkdownView source={content} />
    </div>
  )
}

/** Rows/columns rendered at once; the note under the grid says when it is capped. */
export const SHEET_RENDER_ROW_CAP = 500
export const SHEET_RENDER_COLUMN_CAP = 50

const NUMERIC_CELL_RE = /^[+-]?\$?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?$/

export interface SheetGridProps {
  content: string
  /** Optional sheet title used for Excel (.xlsx) tab name and filename. */
  title?: string
  /** When true (and `onSave` is provided), cells can be edited directly with formulas and saved as a new version. */
  editable?: boolean
  onSave?: (nextCsv: string) => Promise<void>
  /** Optional server-backed `.xlsx` exporter (used for stored/shared library artifacts). */
  onExportXlsx?: () => Promise<void> | void
}

/**
 * Interactive spreadsheet view with Excel-style column/row headers, a safe
 * built-in formula engine (`=SUM`, `=AVERAGE`, `=IF`, `=MIN`, `=MAX`, cell
 * references & ranges), formula bar, sorting/filtering, inline cell editing,
 * and real `.xlsx` formula export.
 */
export function SheetGrid({
  content,
  title,
  editable = false,
  onSave,
  onExportXlsx,
}: SheetGridProps) {
  const parsed = useMemo(() => {
    try {
      return { rows: parseCsv(content), error: '' }
    } catch (err) {
      return { rows: [] as string[][], error: err instanceof Error ? err.message : 'Invalid CSV' }
    }
  }, [content])

  const [draftRows, setDraftRows] = useState<string[][] | null>(null)
  const [selected, setSelected] = useState<{ row: number; col: number }>({ row: 0, col: 0 })
  const [editingCell, setEditingCell] = useState<{ row: number; col: number } | null>(null)
  const [filterText, setFilterText] = useState('')
  const [sortState, setSortState] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [exportingXlsx, setExportingXlsx] = useState(false)

  useEffect(() => {
    setDraftRows(null)
    setEditingCell(null)
    setSaveError('')
    setSortState(null)
    setSelected({ row: 0, col: 0 })
  }, [content])

  const activeRows = draftRows ?? parsed.rows
  const dirty = draftRows !== null

  const windowInfo = useMemo(
    () => sheetGridWindow(activeRows, SHEET_RENDER_COLUMN_CAP),
    [activeRows],
  )
  const colCount = Math.max(windowInfo.columnCount, activeRows.length > 0 ? 1 : 0)

  const evaluated = useMemo(
    () => evaluateSheetGrid(activeRows, colCount),
    [activeRows, colCount],
  )

  if (parsed.error && !draftRows) {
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

  const canEdit = Boolean(editable && onSave)

  function cloneGrid(): string[][] {
    return activeRows.map((row) =>
      Array.from({ length: colCount }, (_, c) => row[c] ?? ''),
    )
  }

  function updateCell(r: number, c: number, value: string) {
    if (!canEdit) return
    const next = cloneGrid()
    if (!next[r]) return
    next[r]![c] = value
    setDraftRows(next)
    setSaveError('')
  }

  function handleAddRow() {
    if (!canEdit) return
    const next = cloneGrid()
    next.push(Array.from({ length: Math.max(colCount, 1) }, () => ''))
    setDraftRows(next)
    setSelected({ row: next.length - 1, col: 0 })
  }

  function handleAddColumn() {
    if (!canEdit || colCount >= SHEET_RENDER_COLUMN_CAP) return
    const next = cloneGrid().map((row, idx) => [
      ...row,
      idx === 0 ? `Column ${columnIndexToLabel(colCount)}` : '',
    ])
    setDraftRows(next)
    setSelected({ row: 0, col: colCount })
  }

  function handleDeleteRow() {
    if (!canEdit || activeRows.length <= 1) return
    const targetRow = Math.min(selected.row, activeRows.length - 1)
    const next = cloneGrid().filter((_, idx) => idx !== targetRow)
    setDraftRows(next)
    setSelected({ row: Math.max(0, targetRow - 1), col: selected.col })
    setEditingCell(null)
  }

  function handleDeleteColumn() {
    if (!canEdit || colCount <= 1) return
    const targetCol = Math.min(selected.col, colCount - 1)
    const next = cloneGrid().map((row) => row.filter((_, idx) => idx !== targetCol))
    setDraftRows(next)
    setSelected({ row: selected.row, col: Math.max(0, targetCol - 1) })
    setEditingCell(null)
  }

  async function handleSaveSheet() {
    if (!onSave || !draftRows || saving) return
    setSaving(true)
    setSaveError('')
    try {
      await onSave(serializeCsv(draftRows))
      setDraftRows(null)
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
      const csvSource = dirty ? serializeCsv(activeRows) : content
      const bytes = buildSheetXlsxBytes(csvSource, title)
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
  const selectedCell = evaluated[clampedRow]?.[clampedCol]
  const selectedRef = `${columnIndexToLabel(clampedCol)}${clampedRow + 1}`

  return (
    <div className="sheet-shell">
      <div className="sheet-toolbar">
        <span className="sheet-cell-ref" aria-label="Selected cell">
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
              {dirty ? (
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
                      setDraftRows(null)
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
          <button
            type="button"
            className="ghost small"
            disabled={exportingXlsx}
            onClick={() => void handleExportXlsx()}
          >
            {exportingXlsx ? 'Exporting…' : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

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
                      cell?.error ? 'sheet-cell-error' : '',
                      cell?.isFormula ? 'sheet-cell-formula' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')
                    return (
                      <td
                        key={c}
                        className={classes || undefined}
                        title={cell?.isFormula ? `${cell.raw} → ${display}` : undefined}
                        onClick={() => setSelected({ row: r, col: c })}
                        onDoubleClick={() => {
                          if (!canEdit) return
                          setSelected({ row: r, col: c })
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
                                setSelected({
                                  row: Math.min(r + 1, activeRows.length - 1),
                                  col: c,
                                })
                              } else if (e.key === 'Tab') {
                                e.preventDefault()
                                setEditingCell(null)
                                setSelected({
                                  row: r,
                                  col: Math.min(c + 1, colCount - 1),
                                })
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

/** Slides: one slide at a time, prev/next + position, arrow keys when focused. */
export function SlidesView({ content }: { content: string }) {
  const slides = useMemo(() => splitSlides(content), [content])
  const [index, setIndex] = useState(0)
  const deckRef = useRef<HTMLDivElement>(null)
  const current = Math.min(index, Math.max(slides.length - 1, 0))

  useEffect(() => {
    setIndex(0)
  }, [content])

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

/**
 * Interactive HTML app artifact: rendered in a sandboxed
 * iframe with `allow-scripts` only (opaque origin — no hub cookies, DOM, or
 * storage access) plus a strict injected CSP, a wrapper document whose
 * `frame-src 'none'` stops the artifact navigating its own frame away
 * (#61, see sandboxed-html.ts), and an explicit click-to-run gate so
 * untrusted streamed or org-shared HTML never auto-executes on render.
 */
export function InteractiveAppView({ content, title }: { content: string; title?: string }) {
  const [running, setRunning] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const wrappedContent = useMemo(() => buildSandboxedArtifactDocument(content), [content])

  useEffect(() => {
    setRunning(false)
  }, [content])

  if (!content.trim()) {
    return <EmptyState title="Empty app" description="This interactive app is empty." />
  }

  return (
    <div className="interactive-app-view">
      <div className="small interactive-app-toolbar">
        <span className="muted">Sandboxed HTML (isolated origin; network loads, navigation and prerender blocked)</span>
        <span className="spacer" />
        {running ? (
          <>
            <button
              type="button"
              className="ghost small"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              Reload app
            </button>
            <button
              type="button"
              className="ghost small"
              onClick={() => setRunning(false)}
            >
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary small"
            onClick={() => {
              setReloadNonce((n) => n + 1)
              setRunning(true)
            }}
          >
            Run interactive preview
          </button>
        )}
      </div>
      {running ? (
        <iframe
          key={reloadNonce}
          className="artifacts-frame interactive-app-iframe"
          title={title ? `Interactive app: ${title}` : 'Interactive app artifact'}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={wrappedContent}
        />
      ) : (
        <div className="interactive-app-paused">
          <p className="muted small interactive-app-paused-copy">
            Preview is paused until you run it. Scripts run in an isolated sandbox that can&apos;t reach
            your session, and the hub blocks the known network channels: resource loads, navigation,
            speculative prerender and WebRTC. That&apos;s enforced in the page, not a browser network
            boundary, so don&apos;t type secrets into an artifact you don&apos;t trust.
          </p>
          <button
            type="button"
            className="primary small"
            onClick={() => {
              setReloadNonce((n) => n + 1)
              setRunning(true)
            }}
          >
            Run interactive preview
          </button>
        </div>
      )}
    </div>
  )
}
