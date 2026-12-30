import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react'
import {
  buildSheetXlsxBytes,
  columnIndexToLabel,
  evaluateSheetGrid,
  formatSheetRangeRef,
  parseCsv,
  serializeCsv,
  sheetGridWindow,
} from '@morehelm/shared'
import {
  formatAiPeerActivity,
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
  SHEET_FILL_COLORS,
  SHEET_FONT_SIZES,
  SHEET_TEXT_COLORS,
  applyStyleToRange,
  attachSheetStyleTrailer,
  clearStyleInRange,
  createSheetHistory,
  extractChartFromRange,
  formatCellDisplayValue,
  getCellStyle,
  parseTsvClipboard,
  pushSheetHistory,
  redoSheetHistory,
  serializeRangeToTsv,
  setSheetColumnWidth,
  setSheetFreezeHeader,
  shiftStylesOnColDelete,
  shiftStylesOnRowDelete,
  splitSheetStyleTrailer,
  undoSheetHistory,
  type SheetAlign,
  type SheetCellRange,
  type SheetCellStyle,
  type SheetChartDataset,
  type SheetChartKind,
  type SheetColorKey,
  type SheetFillKey,
  type SheetFontFamily,
  type SheetHistoryState,
  type SheetNumFmt,
  type SheetWorkbookStyleMeta,
} from '../rich-sheet-model.js'
import '../styles/office-sheet.css'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  Popover,
  StatusDot,
  Tag,
} from '../ui/index.js'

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

interface SheetSnapshot {
  workbook: MultiSheetWorkbook
  style: SheetWorkbookStyleMeta
}

function slugifySheetFilename(raw?: string): string {
  const lower = (raw ?? 'sheet').toLowerCase()
  let out = ''
  let lastDash = true
  for (let i = 0; i < lower.length && out.length < 40; i += 1) {
    const ch = lower[i]!
    const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
    if (isAlnum) {
      out += ch
      lastDash = false
    } else if (!lastDash) {
      out += '-'
      lastDash = true
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1)
  return out || 'sheet'
}

function formatAxisTick(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(1)
}

function truncateLabel(text: string, max = 12): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function AlignIcon({ align }: { align: SheetAlign }) {
  return (
    <svg className="rs-align-svg" viewBox="0 0 14 14" aria-hidden="true">
      {align === 'left' ? (
        <>
          <rect x="1" y="2.5" width="12" height="1.5" fill="currentColor" />
          <rect x="1" y="6.25" width="8.5" height="1.5" fill="currentColor" />
          <rect x="1" y="10" width="10.5" height="1.5" fill="currentColor" />
        </>
      ) : align === 'center' ? (
        <>
          <rect x="1" y="2.5" width="12" height="1.5" fill="currentColor" />
          <rect x="2.75" y="6.25" width="8.5" height="1.5" fill="currentColor" />
          <rect x="1.75" y="10" width="10.5" height="1.5" fill="currentColor" />
        </>
      ) : (
        <>
          <rect x="1" y="2.5" width="12" height="1.5" fill="currentColor" />
          <rect x="4.5" y="6.25" width="8.5" height="1.5" fill="currentColor" />
          <rect x="2.5" y="10" width="10.5" height="1.5" fill="currentColor" />
        </>
      )}
    </svg>
  )
}

function SheetRangeChart({
  dataset,
  rangeLabel,
  kind,
  onKindChange,
  onClose,
}: {
  dataset: SheetChartDataset | null
  rangeLabel: string
  kind: SheetChartKind
  onKindChange: (next: SheetChartKind) => void
  onClose: () => void
}) {
  const width = 600
  const height = 216
  const padL = 48
  const padR = 16
  const padT = 16
  const padB = 34
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const renderSvg = () => {
    if (!dataset || dataset.labels.length === 0 || dataset.series.length === 0) {
      return (
        <p className="rs-chart-empty">
          Select a range with numeric values (Shift+Click to select a range) to render an offline chart.
        </p>
      )
    }

    if (kind === 'pie') {
      const firstSeries = dataset.series[0]!
      const positive = firstSeries.values.map((v) => Math.max(0, v))
      const total = positive.reduce((sum, v) => sum + v, 0)
      if (total <= 0) {
        return (
          <p className="rs-chart-empty">
            Pie charts require positive numeric values in the selected range.
          </p>
        )
      }
      const cx = 140
      const cy = height / 2
      const radius = 78
      const nonZeroCount = positive.filter((v) => v > 0).length
      let startAngle = -Math.PI / 2

      return (
        <div className="rs-chart-canvas-wrap">
          <svg
            className="rs-chart-svg"
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={`Pie chart of ${dataset.title}`}
          >
            {nonZeroCount === 1
              ? positive.map((val, idx) =>
                  val > 0 ? (
                    <circle
                      key={idx}
                      cx={cx}
                      cy={cy}
                      r={radius}
                      className={`rs-chart-pie-slice rs-chart-s${idx % 6}`}
                    >
                      <title>{`${dataset.labels[idx]}: ${val} (100%)`}</title>
                    </circle>
                  ) : null,
                )
              : positive.map((val, idx) => {
                  if (val <= 0) return null
                  const frac = val / total
                  const angle = frac * Math.PI * 2
                  const endAngle = startAngle + angle
                  const x1 = cx + radius * Math.cos(startAngle)
                  const y1 = cy + radius * Math.sin(startAngle)
                  const x2 = cx + radius * Math.cos(endAngle)
                  const y2 = cy + radius * Math.sin(endAngle)
                  const largeArc = angle > Math.PI ? 1 : 0
                  const d = `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
                  startAngle = endAngle
                  return (
                    <path
                      key={idx}
                      d={d}
                      className={`rs-chart-pie-slice rs-chart-s${idx % 6}`}
                    >
                      <title>{`${dataset.labels[idx]}: ${val} (${(frac * 100).toFixed(1)}%)`}</title>
                    </path>
                  )
                })}
            {dataset.labels.slice(0, 8).map((label, idx) => {
              const val = positive[idx] ?? 0
              const pct = ((val / total) * 100).toFixed(1)
              const ly = 28 + idx * 22
              return (
                <g key={idx}>
                  <rect
                    x={252}
                    y={ly - 9}
                    width={10}
                    height={10}
                    rx={2}
                    className={`rs-chart-bar rs-chart-s${idx % 6}`}
                  />
                  <text x={268} y={ly} className="rs-chart-cat-label">
                    {`${truncateLabel(label, 22)} — ${formatAxisTick(val)} (${pct}%)`}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>
      )
    }

    const allVals = dataset.series.flatMap((s) => s.values)
    let minVal = Math.min(0, ...allVals)
    let maxVal = Math.max(0, ...allVals)
    if (minVal === maxVal) maxVal = minVal + 1
    const span = maxVal - minVal
    const yFor = (v: number) => padT + plotH - ((v - minVal) / span) * plotH
    const zeroY = yFor(0)
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => minVal + t * span)
    const pointCount = dataset.labels.length
    const groupW = plotW / Math.max(pointCount, 1)
    const labelStep = pointCount > 10 ? Math.ceil(pointCount / 10) : 1

    return (
      <div className="rs-chart-canvas-wrap">
        <svg
          className="rs-chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${kind === 'bar' ? 'Bar' : 'Line'} chart of ${dataset.title}`}
        >
          {ticks.map((tick, idx) => {
            const y = yFor(tick)
            return (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={y}
                  x2={width - padR}
                  y2={y}
                  className={idx === 0 ? 'rs-chart-axis' : 'rs-chart-gridline'}
                />
                <text
                  x={padL - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="rs-chart-axis-label"
                >
                  {formatAxisTick(tick)}
                </text>
              </g>
            )
          })}
          <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} className="rs-chart-axis" />
          <line x1={padL} y1={zeroY} x2={width - padR} y2={zeroY} className="rs-chart-axis" />

          {kind === 'bar'
            ? dataset.labels.map((label, pIdx) => {
                const sCount = dataset.series.length
                const innerW = Math.max(8, groupW * 0.72)
                const barW = Math.max(3, innerW / sCount - 2)
                const groupLeft = padL + pIdx * groupW + (groupW - innerW) / 2
                return (
                  <g key={pIdx}>
                    {dataset.series.map((s, sIdx) => {
                      const val = s.values[pIdx] ?? 0
                      const yVal = yFor(val)
                      const barY = Math.min(zeroY, yVal)
                      const barH = Math.max(1.5, Math.abs(zeroY - yVal))
                      const x = groupLeft + sIdx * (barW + 2)
                      return (
                        <rect
                          key={sIdx}
                          x={x}
                          y={barY}
                          width={barW}
                          height={barH}
                          rx={1.5}
                          className={`rs-chart-bar rs-chart-s${sIdx % 6}`}
                        >
                          <title>{`${label} · ${s.name}: ${val}`}</title>
                        </rect>
                      )
                    })}
                  </g>
                )
              })
            : dataset.series.map((s, sIdx) => {
                const coords = s.values.map((val, pIdx) => ({
                  x: padL + pIdx * groupW + groupW / 2,
                  y: yFor(val),
                  val,
                  label: dataset.labels[pIdx] ?? '',
                }))
                const pts = coords.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
                return (
                  <g key={sIdx}>
                    <polyline
                      points={pts}
                      className={`rs-chart-line rs-chart-s${sIdx % 6}`}
                    />
                    {coords.map((pt, pIdx) => (
                      <circle
                        key={pIdx}
                        cx={pt.x}
                        cy={pt.y}
                        r={3.5}
                        className={`rs-chart-point rs-chart-s${sIdx % 6}`}
                      >
                        <title>{`${pt.label} · ${s.name}: ${pt.val}`}</title>
                      </circle>
                    ))}
                  </g>
                )
              })}

          {dataset.labels.map((label, pIdx) => {
            if (pIdx % labelStep !== 0 && pIdx !== pointCount - 1) return null
            const cx = padL + pIdx * groupW + groupW / 2
            return (
              <text
                key={pIdx}
                x={cx}
                y={height - 10}
                textAnchor="middle"
                className="rs-chart-cat-label"
              >
                {truncateLabel(label, pointCount > 6 ? 8 : 12)}
              </text>
            )
          })}
        </svg>
      </div>
    )
  }

  return (
    <section className="rs-chart-card" aria-label="Range chart">
      <div className="rs-chart-header">
        <div className="rs-chart-title-wrap">
          <h4 className="rs-chart-title">{dataset ? dataset.title : 'Range → Chart'}</h4>
          <Tag tone="neutral">{rangeLabel}</Tag>
        </div>
        <div className="rs-chart-controls">
          <ButtonGroup>
            {(['bar', 'line', 'pie'] as const).map((k) => (
              <Button
                key={k}
                size="sm"
                variant={kind === k ? 'primary' : 'secondary'}
                onClick={() => onKindChange(k)}
              >
                {k === 'bar' ? 'Bar' : k === 'line' ? 'Line' : 'Pie'}
              </Button>
            ))}
          </ButtonGroup>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Close chart"
            onClick={onClose}
          >
            <Icon name="x" size={14} />
          </Button>
        </div>
      </div>

      {renderSvg()}

      {dataset && kind !== 'pie' ? (
        <div className="rs-chart-legend" aria-label="Chart series legend">
          {dataset.series.map((s, idx) => (
            <span key={s.name + idx} className="rs-chart-legend-item">
              <span className={`rs-chart-legend-swatch rs-chart-s${idx % 6}`} />
              <span>{s.name}</span>
            </span>
          ))}
        </div>
      ) : null}
    </section>
  )
}

/**
 * Rich Spreadsheet Editor upgrading MoreHelm's Sheet view with a formatting
 * ribbon, non-destructive number formats, per-cell typography/color/alignment,
 * drag-to-resize columns, frozen header toggle, unified Undo/Redo history,
 * multi-cell TSV copy/paste, offline Range → Chart SVG visualizations, live
 * Team + AI co-editor presence, and styled Excel `.xlsx` export.
 */
export function RichSheetEditor({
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
  const parsedSource = useMemo(() => {
    const split = splitSheetStyleTrailer(content)
    const workbook = parseMultiSheetWorkbook(split.body, title)
    return { workbook, style: split.style }
  }, [content, title])

  const [history, setHistory] = useState<SheetHistoryState<SheetSnapshot>>(() =>
    createSheetHistory(parsedSource),
  )
  const [activeSheetIndex, setActiveSheetIndex] = useState(0)
  const [selected, setSelected] = useState<{ row: number; col: number }>({ row: 0, col: 0 })
  const [rangeEnd, setRangeEnd] = useState<{ row: number; col: number } | null>(null)
  const [editingCell, setEditingCell] = useState<{ row: number; col: number } | null>(null)
  const [inlineDraft, setInlineDraft] = useState('')
  const [filterText, setFilterText] = useState('')
  const [sortState, setSortState] = useState<{ col: number; dir: 'asc' | 'desc' } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [exportingXlsx, setExportingXlsx] = useState(false)
  const [textColorOpen, setTextColorOpen] = useState(false)
  const [fillColorOpen, setFillColorOpen] = useState(false)
  const [showChart, setShowChart] = useState(false)
  const [chartKind, setChartKind] = useState<SheetChartKind>('bar')
  const [resizingCol, setResizingCol] = useState<{ col: number; width: number } | null>(null)

  const lastFormulaCellKeyRef = useRef<string | null>(null)
  const cleanupResizeRef = useRef<(() => void) | null>(null)
  const lastSavedFullRef = useRef<string | null>(null)
  const prevSourceRef = useRef(parsedSource)

  useEffect(() => {
    const prevSource = prevSourceRef.current
    if (prevSource === parsedSource) return
    prevSourceRef.current = parsedSource
    setSaveError('')
    lastFormulaCellKeyRef.current = null

    if (lastSavedFullRef.current !== null && content === lastSavedFullRef.current) {
      // Echo of our own Save version: clear dirty flag while keeping Undo history intact.
      setHistory((prev) => ({
        ...prev,
        present: parsedSource,
      }))
      return
    }

    setHistory((prev) => {
      const localStyleEdited = prev.present.style !== prevSource.style
      const incomingStyleUnchanged =
        JSON.stringify(parsedSource.style) === JSON.stringify(prevSource.style)
      if (localStyleEdited && incomingStyleUnchanged) {
        return {
          ...prev,
          present: {
            workbook: parsedSource.workbook,
            style: prev.present.style,
          },
        }
      }
      return createSheetHistory(parsedSource)
    })
    setEditingCell(null)
  }, [parsedSource, content])

  useEffect(() => {
    return () => {
      cleanupResizeRef.current?.()
      cleanupResizeRef.current = null
    }
  }, [])

  const activeWorkbook = history.present.workbook
  const activeStyle = history.present.style
  const dirty =
    activeWorkbook !== parsedSource.workbook || activeStyle !== parsedSource.style

  const clampedSheetIndex = Math.max(
    0,
    Math.min(activeSheetIndex, Math.max(0, activeWorkbook.sheets.length - 1)),
  )
  const activeSheet = activeWorkbook.sheets[clampedSheetIndex] ?? {
    name: title || 'Sheet 1',
    csv: '',
  }
  const isMultiSheet = activeWorkbook.sheets.length > 1
  const tabStyle = activeStyle.sheets[String(clampedSheetIndex)]
  const freezeHeader = tabStyle?.freezeHeader !== false

  const parsed = useMemo(() => {
    try {
      return { rows: parseCsv(activeSheet.csv), error: '' }
    } catch (err) {
      return {
        rows: [] as string[][],
        error: err instanceof Error ? err.message : 'Invalid CSV',
      }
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

  if (parsed.error && !dirty) {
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

  const clampedRow = Math.min(selected.row, activeRows.length - 1)
  const clampedCol = Math.min(selected.col, Math.max(colCount - 1, 0))
  const clampedEndRow = Math.min(rangeEnd?.row ?? clampedRow, activeRows.length - 1)
  const clampedEndCol = Math.min(rangeEnd?.col ?? clampedCol, Math.max(colCount - 1, 0))
  const selR0 = Math.min(clampedRow, clampedEndRow)
  const selR1 = Math.max(clampedRow, clampedEndRow)
  const selC0 = Math.min(clampedCol, clampedEndCol)
  const selC1 = Math.max(clampedCol, clampedEndCol)
  const currentRange: SheetCellRange = { r0: selR0, r1: selR1, c0: selC0, c1: selC1 }

  const selectedCell = evaluated[clampedRow]?.[clampedCol]
  const selectedRef = formatSheetRangeRef(selR0, selC0, selR1, selC1)
  const selectedStyle: SheetCellStyle =
    getCellStyle(activeStyle, clampedSheetIndex, clampedRow, clampedCol) ?? {}

  const activeFont: SheetFontFamily = selectedStyle.fontFamily ?? 'sans'
  const activeFontSize = selectedStyle.fontSizePx ?? 13
  const activeTextColor: SheetColorKey = selectedStyle.textColor ?? 'default'
  const activeFillColor: SheetFillKey = selectedStyle.fillColor ?? 'none'
  const activeNumFmt: SheetNumFmt = selectedStyle.numFmt ?? 'auto'

  const effectiveChartRange: SheetCellRange =
    selR0 === selR1 && selC0 === selC1
      ? {
          r0: 0,
          r1: Math.min(activeRows.length - 1, 29),
          c0: 0,
          c1: Math.min(colCount - 1, 6),
        }
      : currentRange
  const chartRangeLabel = formatSheetRangeRef(
    effectiveChartRange.r0,
    effectiveChartRange.c0,
    effectiveChartRange.r1,
    effectiveChartRange.c1,
  )
  const chartDataset = showChart
    ? extractChartFromRange(activeRows, evaluated, effectiveChartRange)
    : null

  function commitSnapshot(next: SheetSnapshot, coalesceFormulaKey?: string) {
    setSaveError('')
    if (coalesceFormulaKey && lastFormulaCellKeyRef.current === coalesceFormulaKey) {
      setHistory((prev) => ({
        ...prev,
        present: next,
        future: [],
      }))
      return
    }
    lastFormulaCellKeyRef.current = coalesceFormulaKey ?? null
    setHistory((prev) => pushSheetHistory(prev, next))
  }

  function handleUndo() {
    if (!canEdit || history.past.length === 0) return
    lastFormulaCellKeyRef.current = null
    setEditingCell(null)
    setHistory((prev) => undoSheetHistory(prev))
  }

  function handleRedo() {
    if (!canEdit || history.future.length === 0) return
    lastFormulaCellKeyRef.current = null
    setEditingCell(null)
    setHistory((prev) => redoSheetHistory(prev))
  }

  function cloneGrid(minRows = activeRows.length, minCols = colCount): string[][] {
    const targetRows = Math.max(activeRows.length, minRows)
    const targetCols = Math.min(SHEET_RENDER_COLUMN_CAP, Math.max(colCount, minCols))
    return Array.from({ length: targetRows }, (_, r) => {
      const row = activeRows[r] ?? []
      return Array.from({ length: targetCols }, (__, c) => row[c] ?? '')
    })
  }

  function applyNextSheetRows(
    nextRows: string[][],
    nextStyle: SheetWorkbookStyleMeta = activeStyle,
    coalesceFormulaKey?: string,
  ) {
    const nextCsv = serializeCsv(nextRows)
    const nextWb = replaceSheetInWorkbook(activeWorkbook, clampedSheetIndex, nextCsv)
    commitSnapshot({ workbook: nextWb, style: nextStyle }, coalesceFormulaKey)
  }

  function applyRangeStylePatch(patch: Partial<SheetCellStyle>) {
    if (!canEdit) return
    const nextStyle = applyStyleToRange(activeStyle, clampedSheetIndex, currentRange, patch)
    commitSnapshot({ workbook: activeWorkbook, style: nextStyle })
  }

  function handleAdjustDecimals(delta: number) {
    if (!canEdit) return
    const targetFmt: SheetNumFmt =
      activeNumFmt === 'currency' || activeNumFmt === 'percent' || activeNumFmt === 'number'
        ? activeNumFmt
        : 'number'
    const baseDecimals =
      selectedStyle.decimals ?? (targetFmt === 'percent' ? 1 : 2)
    const nextDecimals = Math.max(0, Math.min(6, baseDecimals + delta))
    applyRangeStylePatch({ numFmt: targetFmt, decimals: nextDecimals })
  }

  function handleToggleNumFmt(fmt: SheetNumFmt) {
    if (!canEdit) return
    if (fmt === 'auto' || activeNumFmt === fmt) {
      applyRangeStylePatch({ numFmt: 'auto' })
      return
    }
    if (fmt === 'currency') {
      applyRangeStylePatch({ numFmt: 'currency', decimals: selectedStyle.decimals ?? 2 })
    } else if (fmt === 'percent') {
      applyRangeStylePatch({ numFmt: 'percent', decimals: selectedStyle.decimals ?? 1 })
    } else if (fmt === 'number') {
      applyRangeStylePatch({ numFmt: 'number', decimals: selectedStyle.decimals ?? 2 })
    } else {
      applyRangeStylePatch({ numFmt: 'date' })
    }
  }

  function handleClearRangeFormatting() {
    if (!canEdit) return
    const nextStyle = clearStyleInRange(activeStyle, clampedSheetIndex, currentRange)
    commitSnapshot({ workbook: activeWorkbook, style: nextStyle })
  }

  function handleToggleFreezeHeader() {
    const nextStyle = setSheetFreezeHeader(activeStyle, clampedSheetIndex, !freezeHeader)
    commitSnapshot({ workbook: activeWorkbook, style: nextStyle })
  }

  function selectCell(r: number, c: number, extendRange = false) {
    const nextAnchor = extendRange ? selected : { row: r, col: c }
    const nextEnd = extendRange ? { row: r, col: c } : null
    lastFormulaCellKeyRef.current = null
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

  function updateCell(r: number, c: number, value: string, coalesceKey?: string) {
    if (!canEdit) return
    const next = cloneGrid()
    if (!next[r]) return
    next[r]![c] = value
    applyNextSheetRows(next, activeStyle, coalesceKey)
    if (!isMultiSheet) {
      onCellEdit?.(r, c, value)
    }
  }

  function startInlineEdit(r: number, c: number) {
    if (!canEdit) return
    selectCell(r, c, false)
    setEditingCell({ row: r, col: c })
    setInlineDraft(activeRows[r]?.[c] ?? '')
  }

  function commitInlineEdit(moveNext?: 'down' | 'right') {
    if (!editingCell) return
    const { row, col } = editingCell
    const prevValue = activeRows[row]?.[col] ?? ''
    setEditingCell(null)
    if (inlineDraft !== prevValue) {
      updateCell(row, col, inlineDraft)
    }
    if (moveNext === 'down') {
      selectCell(Math.min(row + 1, activeRows.length - 1), col)
    } else if (moveNext === 'right') {
      selectCell(row, Math.min(col + 1, colCount - 1))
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
    const nextStyle = shiftStylesOnRowDelete(activeStyle, clampedSheetIndex, targetRow)
    applyNextSheetRows(next, nextStyle)
    selectCell(Math.max(0, targetRow - 1), selected.col)
    setEditingCell(null)
  }

  function handleDeleteColumn() {
    if (!canEdit || colCount <= 1) return
    const targetCol = Math.min(selected.col, colCount - 1)
    const next = cloneGrid().map((row) => row.filter((_, idx) => idx !== targetCol))
    const nextStyle = shiftStylesOnColDelete(activeStyle, clampedSheetIndex, targetCol)
    applyNextSheetRows(next, nextStyle)
    selectCell(selected.row, Math.max(0, targetCol - 1))
    setEditingCell(null)
  }

  function handleSwitchSheet(nextIdx: number) {
    setActiveSheetIndex(nextIdx)
    setSelected({ row: 0, col: 0 })
    setRangeEnd(null)
    setEditingCell(null)
    setSortState(null)
    lastFormulaCellKeyRef.current = null
  }

  function handleAddSheetTab() {
    if (!canEdit) return
    const nextWb = addSheetToWorkbook(activeWorkbook)
    commitSnapshot({ workbook: nextWb, style: activeStyle })
    handleSwitchSheet(nextWb.sheets.length - 1)
  }

  async function handleSaveSheet() {
    if (!onSave || !dirty || saving) return
    setSaving(true)
    setSaveError('')
    try {
      const body = serializeMultiSheetWorkbook(activeWorkbook)
      const fullContent = attachSheetStyleTrailer(body, activeStyle)
      await onSave(fullContent)
      lastSavedFullRef.current = fullContent
      setEditingCell(null)
      lastFormulaCellKeyRef.current = null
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
      const body = serializeMultiSheetWorkbook(activeWorkbook)
      const fullStyled = attachSheetStyleTrailer(body, activeStyle)
      const bytes = buildSheetXlsxBytes(fullStyled, title || activeSheet.name)
      const blobBytes = new Uint8Array(bytes.byteLength)
      blobBytes.set(bytes)
      const blob = new Blob([blobBytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })
      const slug = slugifySheetFilename(title)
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

  function toggleSort(col: number, forceDir?: 'asc' | 'desc') {
    setSortState((prev) => {
      if (forceDir) {
        if (prev?.col === col && prev.dir === forceDir) return null
        return { col, dir: forceDir }
      }
      if (!prev || prev.col !== col) return { col, dir: 'asc' }
      if (prev.dir === 'asc') return { col, dir: 'desc' }
      return null
    })
  }

  function handleColResizeStart(col: number, e: ReactPointerEvent<HTMLSpanElement>) {
    e.preventDefault()
    e.stopPropagation()
    cleanupResizeRef.current?.()
    const th = e.currentTarget.closest('th')
    const startWidth =
      tabStyle?.colWidths?.[String(col)] ??
      Math.round(th?.getBoundingClientRect().width ?? 120)
    const startX = e.clientX
    let latestWidth = startWidth
    setResizingCol({ col, width: startWidth })

    const onMove = (ev: PointerEvent) => {
      latestWidth = Math.round(Math.max(64, Math.min(480, startWidth + (ev.clientX - startX))))
      setResizingCol({ col, width: latestWidth })
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      cleanupResizeRef.current = null
      setResizingCol(null)
      if (latestWidth !== startWidth) {
        const nextStyle = setSheetColumnWidth(activeStyle, clampedSheetIndex, col, latestWidth)
        commitSnapshot({ workbook: activeWorkbook, style: nextStyle })
      }
    }
    cleanupResizeRef.current = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }

  function isTextInputTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    const tag = target.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
  }

  function handleShellCopy(e: ReactClipboardEvent<HTMLDivElement>) {
    if (isTextInputTarget(e.target)) return
    const tsv = serializeRangeToTsv(activeRows, currentRange)
    e.clipboardData.setData('text/plain', tsv)
    e.preventDefault()
  }

  function handleShellPaste(e: ReactClipboardEvent<HTMLDivElement>) {
    if (!canEdit || isTextInputTarget(e.target)) return
    const text = e.clipboardData.getData('text/plain')
    if (!text) return
    e.preventDefault()
    const matrix = parseTsvClipboard(text)
    if (matrix.length === 0) return
    const maxPasteCols = matrix.reduce((m, row) => Math.max(m, row.length), 1)
    const targetRows = Math.max(activeRows.length, selR0 + matrix.length)
    const targetCols = Math.min(SHEET_RENDER_COLUMN_CAP, Math.max(colCount, selC0 + maxPasteCols))
    const next = cloneGrid(targetRows, targetCols)
    let endR = selR0
    let endC = selC0
    for (let dr = 0; dr < matrix.length; dr += 1) {
      const r = selR0 + dr
      const rowData = matrix[dr]!
      for (let dc = 0; dc < rowData.length; dc += 1) {
        const c = selC0 + dc
        if (c >= SHEET_RENDER_COLUMN_CAP) break
        const val = rowData[dc] ?? ''
        next[r]![c] = val
        endR = Math.max(endR, r)
        endC = Math.max(endC, c)
        if (!isMultiSheet) {
          onCellEdit?.(r, c, val)
        }
      }
    }
    applyNextSheetRows(next)
    setSelected({ row: selR0, col: selC0 })
    setRangeEnd(endR === selR0 && endC === selC0 ? null : { row: endR, col: endC })
  }

  function handleShellKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (isTextInputTarget(e.target)) return
    const mod = e.metaKey || e.ctrlKey
    const lower = e.key.toLowerCase()

    if (mod && lower === 'z') {
      e.preventDefault()
      if (e.shiftKey) handleRedo()
      else handleUndo()
      return
    }
    if (mod && lower === 'y') {
      e.preventDefault()
      handleRedo()
      return
    }
    if (mod && lower === 'b') {
      e.preventDefault()
      applyRangeStylePatch({ bold: !selectedStyle.bold })
      return
    }
    if (mod && lower === 'i') {
      e.preventDefault()
      applyRangeStylePatch({ italic: !selectedStyle.italic })
      return
    }
    if (mod && lower === 'u') {
      e.preventDefault()
      applyRangeStylePatch({ underline: !selectedStyle.underline })
      return
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      const base = e.shiftKey && rangeEnd ? rangeEnd : selected
      const nextR = Math.max(
        0,
        Math.min(
          activeRows.length - 1,
          base.row + (e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0),
        ),
      )
      const nextC = Math.max(
        0,
        Math.min(
          colCount - 1,
          base.col + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0),
        ),
      )
      selectCell(nextR, nextC, e.shiftKey)
      return
    }
    if ((e.key === 'Enter' || e.key === 'F2') && canEdit) {
      e.preventDefault()
      startInlineEdit(clampedRow, clampedCol)
      return
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && canEdit) {
      e.preventDefault()
      const next = cloneGrid()
      for (let r = selR0; r <= selR1; r += 1) {
        for (let c = selC0; c <= selC1; c += 1) {
          if (next[r]) {
            next[r]![c] = ''
            if (!isMultiSheet) onCellEdit?.(r, c, '')
          }
        }
      }
      applyNextSheetRows(next)
    }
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
      if (
        ca?.numeric !== null &&
        ca?.numeric !== undefined &&
        cb?.numeric !== null &&
        cb?.numeric !== undefined
      ) {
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
    <div
      className="sheet-shell rs-sheet-shell"
      tabIndex={0}
      onKeyDown={handleShellKeyDown}
      onCopy={handleShellCopy}
      onPaste={handleShellPaste}
    >
      {aiPeers.length > 0 ? (
        <div
          className="artifact-view-peer-strip"
          role="status"
          aria-label="AI co-editor activity on sheet"
        >
          {aiPeers.map((peer) => (
            <span key={peer.clientId} className="artifact-collab-ai-peer">
              <Icon name="sparkles" size={13} />
              <StatusDot state="working" size="sm" pulse />
              <span className="artifact-collab-ai-activity">{formatAiPeerActivity(peer)}</span>
            </span>
          ))}
        </div>
      ) : null}

      <div className="rs-ribbon" role="toolbar" aria-label="Spreadsheet formatting toolbar">
        {canEdit ? (
          <>
            <div className="rs-ribbon-group" aria-label="History">
              <button
                type="button"
                className="rs-ribbon-btn"
                disabled={history.past.length === 0}
                onClick={handleUndo}
                title="Undo (Ctrl/Cmd+Z)"
                aria-label="Undo"
              >
                ↩
              </button>
              <button
                type="button"
                className="rs-ribbon-btn"
                disabled={history.future.length === 0}
                onClick={handleRedo}
                title="Redo (Ctrl/Cmd+Shift+Z)"
                aria-label="Redo"
              >
                ↪
              </button>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />

            <div className="rs-ribbon-group" aria-label="Typography">
              <select
                className="rs-ribbon-select rs-ribbon-select-font"
                aria-label="Font family"
                value={activeFont}
                onChange={(e) =>
                  applyRangeStylePatch({ fontFamily: e.target.value as SheetFontFamily })
                }
              >
                <option value="sans">Sans</option>
                <option value="serif">Serif</option>
                <option value="mono">Mono</option>
              </select>
              <select
                className="rs-ribbon-select rs-ribbon-select-size"
                aria-label="Font size"
                value={String(activeFontSize)}
                onChange={(e) =>
                  applyRangeStylePatch({ fontSizePx: Number(e.target.value) })
                }
              >
                {SHEET_FONT_SIZES.map((sz) => (
                  <option key={sz} value={String(sz)}>
                    {sz}px
                  </option>
                ))}
              </select>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />

            <div className="rs-ribbon-group" aria-label="Text style">
              <button
                type="button"
                className={`rs-ribbon-btn rs-ribbon-bold${selectedStyle.bold ? ' active' : ''}`}
                aria-pressed={Boolean(selectedStyle.bold)}
                title="Bold (Ctrl/Cmd+B)"
                onClick={() => applyRangeStylePatch({ bold: !selectedStyle.bold })}
              >
                B
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn rs-ribbon-italic${selectedStyle.italic ? ' active' : ''}`}
                aria-pressed={Boolean(selectedStyle.italic)}
                title="Italic (Ctrl/Cmd+I)"
                onClick={() => applyRangeStylePatch({ italic: !selectedStyle.italic })}
              >
                I
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn rs-ribbon-underline${selectedStyle.underline ? ' active' : ''}`}
                aria-pressed={Boolean(selectedStyle.underline)}
                title="Underline (Ctrl/Cmd+U)"
                onClick={() => applyRangeStylePatch({ underline: !selectedStyle.underline })}
              >
                U
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn rs-ribbon-strike${selectedStyle.strike ? ' active' : ''}`}
                aria-pressed={Boolean(selectedStyle.strike)}
                title="Strikethrough"
                onClick={() => applyRangeStylePatch({ strike: !selectedStyle.strike })}
              >
                S
              </button>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />

            <div className="rs-ribbon-group" aria-label="Colors">
              <Popover
                open={textColorOpen}
                onOpenChange={setTextColorOpen}
                ariaLabel="Cell text color palette"
                className="rs-swatch-popover"
                trigger={
                  <button
                    type="button"
                    className={`rs-ribbon-btn rs-color-btn${activeTextColor !== 'default' ? ' active' : ''}`}
                    title="Text color"
                    aria-label="Text color"
                  >
                    <span className="rs-color-letter">A</span>
                    <span className={`rs-color-bar rs-swatch-tc-${activeTextColor}`} />
                  </button>
                }
              >
                <p className="rs-swatch-title">Text color</p>
                <div className="rs-swatch-grid">
                  {SHEET_TEXT_COLORS.map((swatch) => (
                    <button
                      key={swatch.key}
                      type="button"
                      className={`rs-swatch${activeTextColor === swatch.key ? ' rs-swatch-active' : ''}`}
                      onClick={() => {
                        applyRangeStylePatch({ textColor: swatch.key })
                        setTextColorOpen(false)
                      }}
                    >
                      <span className={`rs-swatch-dot rs-swatch-tc-${swatch.key}`} />
                      <span className="rs-swatch-label">{swatch.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>

              <Popover
                open={fillColorOpen}
                onOpenChange={setFillColorOpen}
                ariaLabel="Cell fill color palette"
                className="rs-swatch-popover"
                trigger={
                  <button
                    type="button"
                    className={`rs-ribbon-btn${activeFillColor !== 'none' ? ' active' : ''}`}
                    title="Cell fill color"
                    aria-label="Cell fill color"
                  >
                    <span className={`rs-fill-chip rs-swatch-bg-${activeFillColor}`} />
                  </button>
                }
              >
                <p className="rs-swatch-title">Cell fill</p>
                <div className="rs-swatch-grid">
                  {SHEET_FILL_COLORS.map((swatch) => (
                    <button
                      key={swatch.key}
                      type="button"
                      className={`rs-swatch${activeFillColor === swatch.key ? ' rs-swatch-active' : ''}`}
                      onClick={() => {
                        applyRangeStylePatch({ fillColor: swatch.key })
                        setFillColorOpen(false)
                      }}
                    >
                      <span className={`rs-swatch-dot rs-swatch-bg-${swatch.key}`} />
                      <span className="rs-swatch-label">{swatch.label}</span>
                    </button>
                  ))}
                </div>
              </Popover>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />

            <div className="rs-ribbon-group" aria-label="Alignment and wrap">
              {(['left', 'center', 'right'] as const).map((al) => (
                <button
                  key={al}
                  type="button"
                  className={`rs-ribbon-btn${selectedStyle.align === al ? ' active' : ''}`}
                  aria-label={`Align ${al}`}
                  aria-pressed={selectedStyle.align === al}
                  title={`Align ${al}`}
                  onClick={() => applyRangeStylePatch({ align: al })}
                >
                  <AlignIcon align={al} />
                </button>
              ))}
              <button
                type="button"
                className={`rs-ribbon-btn${selectedStyle.wrap ? ' active' : ''}`}
                aria-pressed={Boolean(selectedStyle.wrap)}
                title="Wrap text in selected cells"
                onClick={() => applyRangeStylePatch({ wrap: !selectedStyle.wrap })}
              >
                Wrap
              </button>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />

            <div className="rs-ribbon-group" aria-label="Number format">
              <button
                type="button"
                className={`rs-ribbon-btn${activeNumFmt === 'currency' ? ' active' : ''}`}
                aria-pressed={activeNumFmt === 'currency'}
                title="Format as Currency ($)"
                onClick={() => handleToggleNumFmt('currency')}
              >
                $
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn${activeNumFmt === 'percent' ? ' active' : ''}`}
                aria-pressed={activeNumFmt === 'percent'}
                title="Format as Percent (%)"
                onClick={() => handleToggleNumFmt('percent')}
              >
                %
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn${activeNumFmt === 'number' ? ' active' : ''}`}
                aria-pressed={activeNumFmt === 'number'}
                title="Format as Number (1,234.00)"
                onClick={() => handleToggleNumFmt('number')}
              >
                1,234
              </button>
              <button
                type="button"
                className="rs-ribbon-btn"
                title="Decrease decimal places"
                aria-label="Decrease decimal places"
                onClick={() => handleAdjustDecimals(-1)}
              >
                .0←
              </button>
              <button
                type="button"
                className="rs-ribbon-btn"
                title="Increase decimal places"
                aria-label="Increase decimal places"
                onClick={() => handleAdjustDecimals(1)}
              >
                .0→
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn${activeNumFmt === 'date' ? ' active' : ''}`}
                aria-pressed={activeNumFmt === 'date'}
                title="Format as ISO Date (YYYY-MM-DD)"
                onClick={() => handleToggleNumFmt('date')}
              >
                Date
              </button>
              <button
                type="button"
                className={`rs-ribbon-btn${activeNumFmt === 'auto' ? ' active' : ''}`}
                aria-pressed={activeNumFmt === 'auto'}
                title="Automatic number format"
                onClick={() => handleToggleNumFmt('auto')}
              >
                Auto
              </button>
            </div>

            <span className="rs-ribbon-sep" aria-hidden="true" />
          </>
        ) : null}

        <div className="rs-ribbon-group" aria-label="View, sort and charts">
          <button
            type="button"
            className={`rs-ribbon-btn${freezeHeader ? ' active' : ''}`}
            aria-pressed={freezeHeader}
            title="Freeze header row while scrolling and in Excel export"
            onClick={handleToggleFreezeHeader}
          >
            Freeze
          </button>
          <button
            type="button"
            className={`rs-ribbon-btn${sortState?.col === clampedCol && sortState.dir === 'asc' ? ' active' : ''}`}
            title={`Sort column ${columnIndexToLabel(clampedCol)} ascending (A–Z)`}
            onClick={() => toggleSort(clampedCol, 'asc')}
          >
            A–Z
          </button>
          <button
            type="button"
            className={`rs-ribbon-btn${sortState?.col === clampedCol && sortState.dir === 'desc' ? ' active' : ''}`}
            title={`Sort column ${columnIndexToLabel(clampedCol)} descending (Z–A)`}
            onClick={() => toggleSort(clampedCol, 'desc')}
          >
            Z–A
          </button>
          <button
            type="button"
            className={`rs-ribbon-btn${showChart ? ' active' : ''}`}
            aria-pressed={showChart}
            title="Range → Chart (offline Bar, Line, or Pie chart)"
            onClick={() => setShowChart((prev) => !prev)}
          >
            <Icon name="activity" size={13} />
            Chart
          </button>
          {canEdit ? (
            <button
              type="button"
              className="rs-ribbon-btn"
              title="Clear formatting from selected range"
              onClick={handleClearRangeFormatting}
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <div className="sheet-toolbar">
        <span
          className="sheet-cell-ref"
          aria-label="Selected cell or range"
          title="Shift+Click another cell to select a range; Ctrl/Cmd+C & V copies/pastes TSV"
        >
          {selectedRef}
        </span>
        <input
          type="text"
          className="sheet-formula-input"
          aria-label={`Formula or value for ${selectedRef}`}
          value={selectedCell?.raw ?? ''}
          readOnly={!canEdit}
          placeholder="Value or formula (e.g. =SUM(B2:B10))"
          onChange={(e) =>
            updateCell(
              clampedRow,
              clampedCol,
              e.target.value,
              `${clampedSheetIndex}:${clampedRow}:${clampedCol}`,
            )
          }
          onBlur={() => {
            lastFormulaCellKeyRef.current = null
          }}
        />
        {selectedCell?.isFormula ? (
          <span className="muted small sheet-eval-badge" title="Evaluated formula result">
            = {formatCellDisplayValue(selectedCell.display, selectedCell.numeric, selectedStyle)}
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
              <Button variant="ghost" size="sm" onClick={handleAddRow}>
                + Row
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={colCount >= SHEET_RENDER_COLUMN_CAP}
                onClick={handleAddColumn}
              >
                + Col
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={activeRows.length <= 1}
                onClick={handleDeleteRow}
              >
                Del row
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={colCount <= 1}
                onClick={handleDeleteColumn}
              >
                Del col
              </Button>
              {dirty && onSave ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={saving}
                    onClick={() => void handleSaveSheet()}
                  >
                    {saving ? 'Saving…' : 'Save version'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => {
                      setHistory(createSheetHistory(parsedSource))
                      setEditingCell(null)
                      setSaveError('')
                      lastFormulaCellKeyRef.current = null
                    }}
                  >
                    Discard
                  </Button>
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

      {showChart ? (
        <SheetRangeChart
          dataset={chartDataset}
          rangeLabel={chartRangeLabel}
          kind={chartKind}
          onKindChange={setChartKind}
          onClose={() => setShowChart(false)}
        />
      ) : null}

      <div className="sheet-grid-wrap">
        <table className={`sheet-grid ${freezeHeader ? 'rs-freeze-header' : 'rs-unfrozen'}`}>
          <thead>
            <tr>
              <th className="sheet-corner" aria-label="Row number">
                #
              </th>
              {Array.from({ length: colCount }, (_, c) => {
                const label = columnIndexToLabel(c)
                const sortMark =
                  sortState?.col === c ? (sortState.dir === 'asc' ? ' ↑' : ' ↓') : ''
                const colWidth =
                  resizingCol?.col === c
                    ? resizingCol.width
                    : tabStyle?.colWidths?.[String(c)]
                return (
                  <th
                    key={c}
                    className="sheet-col-head rs-col-head-resizable"
                    style={colWidth ? { width: colWidth, minWidth: colWidth } : undefined}
                  >
                    <div className="rs-col-head-inner">
                      <button
                        type="button"
                        className="sheet-col-sort"
                        onClick={() => toggleSort(c)}
                        title={`Sort by column ${label}`}
                      >
                        {label}
                        {sortMark}
                      </button>
                      <span
                        className={`rs-col-resizer${resizingCol?.col === c ? ' resizing' : ''}`}
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={`Resize column ${label}`}
                        title={`Drag to resize column ${label}`}
                        onPointerDown={(e) => handleColResizeStart(c, e)}
                      />
                    </div>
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
                    const cellStyle = getCellStyle(activeStyle, clampedSheetIndex, r, c)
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
                    const rawDisplay = cell?.display ?? ''
                    const display = cell?.error
                      ? rawDisplay
                      : formatCellDisplayValue(rawDisplay, cell?.numeric ?? null, cellStyle)
                    const isNumeric =
                      cell?.numeric !== null && cell?.numeric !== undefined
                        ? true
                        : NUMERIC_CELL_RE.test(rawDisplay.trim())
                    const classes = [
                      isNumeric && !cellStyle?.align ? 'num' : '',
                      cellStyle?.fontFamily ? `rs-ff-${cellStyle.fontFamily}` : '',
                      cellStyle?.fontSizePx ? `rs-fs-${cellStyle.fontSizePx}` : '',
                      cellStyle?.bold ? 'rs-bold' : '',
                      cellStyle?.italic ? 'rs-italic' : '',
                      cellStyle?.underline ? 'rs-underline' : '',
                      cellStyle?.strike ? 'rs-strike' : '',
                      cellStyle?.textColor ? `rs-tc-${cellStyle.textColor}` : '',
                      cellStyle?.fillColor ? `rs-bg-${cellStyle.fillColor}` : '',
                      cellStyle?.align ? `rs-align-${cellStyle.align}` : '',
                      cellStyle?.wrap ? 'rs-wrap' : '',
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
                        onDoubleClick={() => startInlineEdit(r, c)}
                      >
                        {isEditing ? (
                          <input
                            type="text"
                            className="sheet-cell-input"
                            autoFocus
                            value={inlineDraft}
                            onChange={(e) => setInlineDraft(e.target.value)}
                            onBlur={() => commitInlineEdit()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                commitInlineEdit('down')
                              } else if (e.key === 'Tab') {
                                e.preventDefault()
                                commitInlineEdit('right')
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
