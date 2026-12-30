/**
 * Pure, zero-DOM data model for MoreHelm's Rich Sheet Editor.
 *
 * Keeps plain CSV and multi-sheet `--- sheet: Name ---` files 100% compatible
 * with AI agents and server `.xlsx` export by persisting cell/column styling in
 * a compact, sanitized trailing `<!-- morehelm-sheet-style: {...} -->` comment
 * (omitted completely when unstyled).
 */
export interface EvaluatedSheetCellLike {
  display: string
  numeric: number | null
}

export type SheetFontFamily = 'sans' | 'serif' | 'mono'
export type SheetColorKey =
  | 'default'
  | 'muted'
  | 'accent'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'purple'
  | 'gray'
export type SheetFillKey =
  | 'none'
  | 'subtle'
  | 'accent'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'purple'
  | 'gray'
export type SheetAlign = 'left' | 'center' | 'right'
export type SheetNumFmt = 'auto' | 'number' | 'currency' | 'percent' | 'date'
export type SheetChartKind = 'bar' | 'line' | 'pie'

export const SHEET_FONT_SIZES = [11, 12, 13, 14, 16, 18] as const

export const SHEET_TEXT_COLORS: readonly { key: SheetColorKey; label: string }[] = [
  { key: 'default', label: 'Default' },
  { key: 'muted', label: 'Muted' },
  { key: 'accent', label: 'Accent' },
  { key: 'blue', label: 'Blue' },
  { key: 'green', label: 'Green' },
  { key: 'amber', label: 'Amber' },
  { key: 'red', label: 'Red' },
  { key: 'purple', label: 'Purple' },
  { key: 'gray', label: 'Gray' },
]

export const SHEET_FILL_COLORS: readonly { key: SheetFillKey; label: string }[] = [
  { key: 'none', label: 'None' },
  { key: 'subtle', label: 'Subtle' },
  { key: 'accent', label: 'Accent tint' },
  { key: 'blue', label: 'Blue tint' },
  { key: 'green', label: 'Green tint' },
  { key: 'amber', label: 'Amber tint' },
  { key: 'red', label: 'Red tint' },
  { key: 'purple', label: 'Purple tint' },
  { key: 'gray', label: 'Gray tint' },
]

export interface SheetCellStyle {
  fontFamily?: SheetFontFamily
  fontSizePx?: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  textColor?: SheetColorKey
  fillColor?: SheetFillKey
  align?: SheetAlign
  wrap?: boolean
  numFmt?: SheetNumFmt
  decimals?: number
}

export interface SheetTabStyleMeta {
  freezeHeader?: boolean
  colWidths?: Record<string, number>
  cells?: Record<string, SheetCellStyle>
}

export interface SheetWorkbookStyleMeta {
  v: 1
  sheets: Record<string, SheetTabStyleMeta>
}

export interface SheetCellRange {
  r0: number
  r1: number
  c0: number
  c1: number
}

export interface SheetChartSeries {
  name: string
  values: number[]
}

export interface SheetChartDataset {
  title: string
  labels: string[]
  series: SheetChartSeries[]
}

export interface SheetHistoryState<T> {
  past: T[]
  present: T
  future: T[]
}

const SHEET_STYLE_PREFIX = '<!-- morehelm-sheet-style:'
const SHEET_STYLE_SUFFIX = '-->'
const MAX_STYLE_JSON_CHARS = 256 * 1024
const MAX_HISTORY = 50
const VALID_FONTS = new Set<string>(['sans', 'serif', 'mono'])
const VALID_COLORS = new Set<string>(SHEET_TEXT_COLORS.map((c) => c.key))
const VALID_FILLS = new Set<string>(SHEET_FILL_COLORS.map((c) => c.key))
const VALID_ALIGNS = new Set<string>(['left', 'center', 'right'])
const VALID_NUM_FMTS = new Set<string>(['auto', 'number', 'currency', 'percent', 'date'])
const CELL_REF_RE = /^([A-Z]{1,3})([1-9]\d{0,5})$/
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function colToLabel(col: number): string {
  if (!Number.isInteger(col) || col < 0) return ''
  let n = col + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function labelToCol(letters: string): number {
  let col = 0
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  return col - 1
}

export function cellCoordToRef(row: number, col: number): string {
  return `${colToLabel(col)}${row + 1}`
}

export function parseA1CellRef(ref: string): { row: number; col: number } | null {
  const m = CELL_REF_RE.exec(ref.toUpperCase())
  if (!m) return null
  return { col: labelToCol(m[1]!), row: Number(m[2]!) - 1 }
}

function cleanCellStyle(style: SheetCellStyle): SheetCellStyle | null {
  const out: SheetCellStyle = {}
  if (style.fontFamily && VALID_FONTS.has(style.fontFamily) && style.fontFamily !== 'sans') {
    out.fontFamily = style.fontFamily
  }
  if (typeof style.fontSizePx === 'number' && Number.isFinite(style.fontSizePx)) {
    const rounded = Math.round(Math.max(11, Math.min(18, style.fontSizePx)))
    if (rounded !== 13) out.fontSizePx = rounded
  }
  if (style.bold === true) out.bold = true
  if (style.italic === true) out.italic = true
  if (style.underline === true) out.underline = true
  if (style.strike === true) out.strike = true
  if (style.textColor && VALID_COLORS.has(style.textColor) && style.textColor !== 'default') {
    out.textColor = style.textColor
  }
  if (style.fillColor && VALID_FILLS.has(style.fillColor) && style.fillColor !== 'none') {
    out.fillColor = style.fillColor
  }
  if (style.align && VALID_ALIGNS.has(style.align)) {
    out.align = style.align
  }
  if (style.wrap === true) out.wrap = true
  if (style.numFmt && VALID_NUM_FMTS.has(style.numFmt) && style.numFmt !== 'auto') {
    out.numFmt = style.numFmt
  }
  if (typeof style.decimals === 'number' && Number.isInteger(style.decimals)) {
    out.decimals = Math.max(0, Math.min(6, style.decimals))
  }
  return Object.keys(out).length > 0 ? out : null
}

function pruneWorkbookStyle(meta: SheetWorkbookStyleMeta): SheetWorkbookStyleMeta {
  const sheets: Record<string, SheetTabStyleMeta> = {}
  for (const [sheetKey, tab] of Object.entries(meta.sheets)) {
    const cleanTab: SheetTabStyleMeta = {}
    if (tab.freezeHeader === false) {
      cleanTab.freezeHeader = false
    } else if (tab.freezeHeader === true) {
      cleanTab.freezeHeader = true
    }
    if (tab.colWidths) {
      const widths: Record<string, number> = {}
      for (const [k, v] of Object.entries(tab.colWidths)) {
        if (/^\d{1,3}$/.test(k) && typeof v === 'number' && Number.isFinite(v)) {
          widths[k] = Math.round(Math.max(64, Math.min(480, v)))
        }
      }
      if (Object.keys(widths).length > 0) cleanTab.colWidths = widths
    }
    if (tab.cells) {
      const cells: Record<string, SheetCellStyle> = {}
      for (const [ref, cell] of Object.entries(tab.cells)) {
        const upper = ref.toUpperCase()
        if (!CELL_REF_RE.test(upper)) continue
        const cleaned = cleanCellStyle(cell)
        if (cleaned) cells[upper] = cleaned
      }
      if (Object.keys(cells).length > 0) cleanTab.cells = cells
    }
    const hasMeaningfulFreeze = cleanTab.freezeHeader === false
    if (hasMeaningfulFreeze || cleanTab.colWidths || cleanTab.cells) {
      sheets[sheetKey] = cleanTab
    }
  }
  return { v: 1, sheets }
}

export function isSheetStyleEmpty(meta: SheetWorkbookStyleMeta): boolean {
  const pruned = pruneWorkbookStyle(meta)
  return Object.keys(pruned.sheets).length === 0
}

/**
 * Linear-time split of a trailing `<!-- morehelm-sheet-style: {...} -->` comment.
 * Returns the clean CSV/multi-sheet body plus sanitized style metadata.
 */
export function splitSheetStyleTrailer(content: string): {
  body: string
  style: SheetWorkbookStyleMeta
} {
  const empty: SheetWorkbookStyleMeta = { v: 1, sheets: {} }
  let end = content.length
  while (
    end > 0 &&
    (content[end - 1] === ' ' ||
      content[end - 1] === '\t' ||
      content[end - 1] === '\n' ||
      content[end - 1] === '\r')
  ) {
    end -= 1
  }
  if (end < SHEET_STYLE_PREFIX.length + SHEET_STYLE_SUFFIX.length) {
    return { body: content, style: empty }
  }
  if (content.slice(end - SHEET_STYLE_SUFFIX.length, end) !== SHEET_STYLE_SUFFIX) {
    return { body: content, style: empty }
  }
  const start = content.lastIndexOf(SHEET_STYLE_PREFIX, end - SHEET_STYLE_SUFFIX.length)
  if (start === -1) return { body: content, style: empty }
  const jsonText = content
    .slice(start + SHEET_STYLE_PREFIX.length, end - SHEET_STYLE_SUFFIX.length)
    .trim()
  if (jsonText.length === 0 || jsonText.length > MAX_STYLE_JSON_CHARS) {
    return { body: content, style: empty }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return { body: content, style: empty }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { body: content, style: empty }
  }
  const rec = parsed as { v?: unknown; sheets?: unknown }
  if (rec.v !== 1 || !rec.sheets || typeof rec.sheets !== 'object' || Array.isArray(rec.sheets)) {
    return { body: content, style: empty }
  }

  const normalizedSheets: Record<string, SheetTabStyleMeta> = {}
  for (const [k, rawTab] of Object.entries(rec.sheets as Record<string, unknown>)) {
    if (!/^\d{1,2}$/.test(k) || !rawTab || typeof rawTab !== 'object' || Array.isArray(rawTab)) {
      continue
    }
    const t = rawTab as Record<string, unknown>
    const tab: SheetTabStyleMeta = {}
    if (typeof t.freezeHeader === 'boolean') tab.freezeHeader = t.freezeHeader
    if (t.colWidths && typeof t.colWidths === 'object' && !Array.isArray(t.colWidths)) {
      tab.colWidths = t.colWidths as Record<string, number>
    }
    if (t.cells && typeof t.cells === 'object' && !Array.isArray(t.cells)) {
      tab.cells = t.cells as Record<string, SheetCellStyle>
    }
    normalizedSheets[k] = tab
  }

  let bodyEnd = start
  if (bodyEnd > 0 && content[bodyEnd - 1] === '\n') bodyEnd -= 1
  if (bodyEnd > 0 && content[bodyEnd - 1] === '\r') bodyEnd -= 1

  return {
    body: content.slice(0, bodyEnd),
    style: pruneWorkbookStyle({ v: 1, sheets: normalizedSheets }),
  }
}

/** Attach style metadata as a trailing HTML comment only when non-empty. */
export function attachSheetStyleTrailer(
  body: string,
  meta: SheetWorkbookStyleMeta,
): string {
  const pruned = pruneWorkbookStyle(meta)
  if (Object.keys(pruned.sheets).length === 0) return body
  const json = JSON.stringify(pruned)
  const sep = body.endsWith('\n') || body.length === 0 ? '' : '\n'
  return `${body}${sep}${SHEET_STYLE_PREFIX} ${json} ${SHEET_STYLE_SUFFIX}`
}

/** Format an evaluated cell value non-destructively according to `numFmt` & `decimals`. */
export function formatCellDisplayValue(
  display: string,
  numeric: number | null,
  style?: SheetCellStyle,
): string {
  if (!style?.numFmt || style.numFmt === 'auto') return display
  if (style.numFmt === 'date') {
    const trimmed = display.trim()
    if (ISO_DATE_RE.test(trimmed)) return trimmed
    const parsedMs = Date.parse(trimmed)
    if (Number.isFinite(parsedMs) && trimmed.length >= 6) {
      const d = new Date(parsedMs)
      const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
      const dd = String(d.getUTCDate()).padStart(2, '0')
      return `${yyyy}-${mm}-${dd}`
    }
    return display
  }
  if (numeric === null || !Number.isFinite(numeric)) return display

  const fmtNumber = (val: number, decimals: number): string => {
    const abs = Math.abs(val)
    const fixed = abs.toFixed(decimals)
    const dot = fixed.indexOf('.')
    const intPart = dot === -1 ? fixed : fixed.slice(0, dot)
    const fracPart = dot === -1 ? '' : fixed.slice(dot)
    let grouped = ''
    for (let i = 0; i < intPart.length; i += 1) {
      if (i > 0 && (intPart.length - i) % 3 === 0) grouped += ','
      grouped += intPart[i]
    }
    return `${grouped}${fracPart}`
  }

  if (style.numFmt === 'currency') {
    const decimals = style.decimals ?? 2
    const sign = numeric < 0 ? '-' : ''
    return `${sign}$${fmtNumber(numeric, decimals)}`
  }
  if (style.numFmt === 'percent') {
    const decimals = style.decimals ?? 1
    const pct = numeric * 100
    const sign = pct < 0 ? '-' : ''
    return `${sign}${fmtNumber(pct, decimals)}%`
  }
  if (style.numFmt === 'number') {
    const decimals = style.decimals ?? 2
    const sign = numeric < 0 ? '-' : ''
    return `${sign}${fmtNumber(numeric, decimals)}`
  }
  return display
}

export function getCellStyle(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  row: number,
  col: number,
): SheetCellStyle | undefined {
  return meta.sheets[String(sheetIndex)]?.cells?.[cellCoordToRef(row, col)]
}

/** Merge a partial style patch into every cell inside `range` (bounded to 2,500 cells). */
export function applyStyleToRange(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  range: SheetCellRange,
  patch: Partial<SheetCellStyle>,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key] ?? {}
  const nextCells: Record<string, SheetCellStyle> = { ...(prevTab.cells ?? {}) }
  const r0 = Math.max(0, Math.min(range.r0, range.r1))
  const r1 = Math.max(range.r0, range.r1)
  const c0 = Math.max(0, Math.min(range.c0, range.c1))
  const c1 = Math.max(range.c0, range.c1)
  let count = 0
  for (let r = r0; r <= r1 && count < 2_500; r += 1) {
    for (let c = c0; c <= c1 && count < 2_500; c += 1) {
      const ref = cellCoordToRef(r, c)
      const merged: SheetCellStyle = { ...(nextCells[ref] ?? {}), ...patch }
      if (patch.bold === false) delete merged.bold
      if (patch.italic === false) delete merged.italic
      if (patch.underline === false) delete merged.underline
      if (patch.strike === false) delete merged.strike
      if (patch.wrap === false) delete merged.wrap
      if (patch.textColor === 'default') delete merged.textColor
      if (patch.fillColor === 'none') delete merged.fillColor
      if (patch.numFmt === 'auto') {
        delete merged.numFmt
        delete merged.decimals
      }
      const cleaned = cleanCellStyle(merged)
      if (cleaned) nextCells[ref] = cleaned
      else delete nextCells[ref]
      count += 1
    }
  }
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: { ...prevTab, cells: nextCells },
    },
  })
}

export function clearStyleInRange(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  range: SheetCellRange,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key]
  if (!prevTab?.cells) return meta
  const nextCells = { ...prevTab.cells }
  const r0 = Math.max(0, Math.min(range.r0, range.r1))
  const r1 = Math.max(range.r0, range.r1)
  const c0 = Math.max(0, Math.min(range.c0, range.c1))
  const c1 = Math.max(range.c0, range.c1)
  for (let r = r0; r <= r1; r += 1) {
    for (let c = c0; c <= c1; c += 1) {
      delete nextCells[cellCoordToRef(r, c)]
    }
  }
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: { ...prevTab, cells: nextCells },
    },
  })
}

export function setSheetColumnWidth(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  col: number,
  widthPx: number,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key] ?? {}
  const clamped = Math.round(Math.max(64, Math.min(480, widthPx)))
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: {
        ...prevTab,
        colWidths: { ...(prevTab.colWidths ?? {}), [String(col)]: clamped },
      },
    },
  })
}

export function setSheetFreezeHeader(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  freeze: boolean,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key] ?? {}
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: { ...prevTab, freezeHeader: freeze },
    },
  })
}

export function shiftStylesOnRowDelete(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  deletedRow: number,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key]
  if (!prevTab?.cells) return meta
  const nextCells: Record<string, SheetCellStyle> = {}
  for (const [ref, style] of Object.entries(prevTab.cells)) {
    const coord = parseA1CellRef(ref)
    if (!coord) continue
    if (coord.row === deletedRow) continue
    const nextRow = coord.row > deletedRow ? coord.row - 1 : coord.row
    nextCells[cellCoordToRef(nextRow, coord.col)] = style
  }
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: { ...prevTab, cells: nextCells },
    },
  })
}

export function shiftStylesOnColDelete(
  meta: SheetWorkbookStyleMeta,
  sheetIndex: number,
  deletedCol: number,
): SheetWorkbookStyleMeta {
  const key = String(sheetIndex)
  const prevTab = meta.sheets[key]
  if (!prevTab) return meta
  const nextCells: Record<string, SheetCellStyle> = {}
  if (prevTab.cells) {
    for (const [ref, style] of Object.entries(prevTab.cells)) {
      const coord = parseA1CellRef(ref)
      if (!coord) continue
      if (coord.col === deletedCol) continue
      const nextCol = coord.col > deletedCol ? coord.col - 1 : coord.col
      nextCells[cellCoordToRef(coord.row, nextCol)] = style
    }
  }
  const nextWidths: Record<string, number> = {}
  if (prevTab.colWidths) {
    for (const [colKey, width] of Object.entries(prevTab.colWidths)) {
      const col = Number(colKey)
      if (!Number.isInteger(col) || col === deletedCol) continue
      const nextCol = col > deletedCol ? col - 1 : col
      nextWidths[String(nextCol)] = width
    }
  }
  return pruneWorkbookStyle({
    v: 1,
    sheets: {
      ...meta.sheets,
      [key]: {
        ...prevTab,
        cells: nextCells,
        colWidths: nextWidths,
      },
    },
  })
}

/** Serialize a selected range of raw cell strings into clipboard TSV. */
export function serializeRangeToTsv(rows: readonly (readonly string[])[], range: SheetCellRange): string {
  const r0 = Math.max(0, Math.min(range.r0, range.r1))
  const r1 = Math.min(rows.length - 1, Math.max(range.r0, range.r1))
  const c0 = Math.max(0, Math.min(range.c0, range.c1))
  const c1 = Math.max(range.c0, range.c1)
  const lines: string[] = []
  for (let r = r0; r <= r1; r += 1) {
    const row = rows[r] ?? []
    const cols: string[] = []
    for (let c = c0; c <= c1; c += 1) {
      cols.push((row[c] ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, ' '))
    }
    lines.push(cols.join('\t'))
  }
  return lines.join('\n')
}

/** Parse pasted TSV/plain clipboard text into a rectangular 2D array of cell values. */
export function parseTsvClipboard(text: string): string[][] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawLines = normalized.split('\n')
  // Trim a single trailing empty line added by Excel / Sheets clipboard copies.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  return rawLines.slice(0, 200).map((line) => line.split('\t').slice(0, 50))
}

/**
 * Extract an offline SVG chart dataset from a selected cell range (supporting
 * formulas via `evaluated`). Uses the first row as series names when non-numeric
 * and the first column as category labels when non-numeric.
 */
export function extractChartFromRange(
  rows: readonly (readonly string[])[],
  evaluated: readonly (readonly EvaluatedSheetCellLike[])[],
  range: SheetCellRange,
): SheetChartDataset | null {
  const r0 = Math.max(0, Math.min(range.r0, range.r1))
  const r1 = Math.min(evaluated.length - 1, Math.max(range.r0, range.r1))
  const c0 = Math.max(0, Math.min(range.c0, range.c1))
  const c1 = Math.max(range.c0, range.c1)
  if (r0 > r1 || c0 > c1) return null

  const numAt = (r: number, c: number): number | null => {
    const n = evaluated[r]?.[c]?.numeric
    return typeof n === 'number' && Number.isFinite(n) ? n : null
  }
  const textAt = (r: number, c: number): string =>
    (evaluated[r]?.[c]?.display || rows[r]?.[c] || '').trim()

  // Detect whether the first selected row is a header row (mostly non-numeric across columns > c0 or all cols).
  let firstRowHasNumeric = false
  for (let c = c0; c <= c1; c += 1) {
    if (numAt(r0, c) !== null) {
      firstRowHasNumeric = true
      break
    }
  }
  const hasHeaderRow = !firstRowHasNumeric && r1 > r0
  const dataR0 = hasHeaderRow ? r0 + 1 : r0

  // Detect whether the first selected column holds category labels (non-numeric).
  let firstColHasTextLabel = false
  let firstColHasNumeric = false
  for (let r = dataR0; r <= r1; r += 1) {
    if (numAt(r, c0) !== null) firstColHasNumeric = true
    else if (textAt(r, c0).length > 0) firstColHasTextLabel = true
  }
  const hasLabelCol = c1 > c0 && firstColHasTextLabel && !firstColHasNumeric
  const dataC0 = hasLabelCol ? c0 + 1 : c0

  const seriesCols: number[] = []
  for (let c = dataC0; c <= c1 && seriesCols.length < 6; c += 1) {
    let anyNum = false
    for (let r = dataR0; r <= r1; r += 1) {
      if (numAt(r, c) !== null) {
        anyNum = true
        break
      }
    }
    if (anyNum) seriesCols.push(c)
  }
  if (seriesCols.length === 0) return null

  const labels: string[] = []
  const maxPoints = 30
  const endRow = Math.min(r1, dataR0 + maxPoints - 1)
  for (let r = dataR0; r <= endRow; r += 1) {
    labels.push(hasLabelCol ? textAt(r, c0) || `Row ${r + 1}` : `Row ${r + 1}`)
  }

  const series: SheetChartSeries[] = seriesCols.map((c) => {
    const headerLabel = hasHeaderRow
      ? textAt(r0, c)
      : r0 > 0 && numAt(0, c) === null
        ? textAt(0, c)
        : ''
    const name = headerLabel || `Column ${colToLabel(c)}`
    const values: number[] = []
    for (let r = dataR0; r <= endRow; r += 1) {
      values.push(numAt(r, c) ?? 0)
    }
    return { name, values }
  })

  const title =
    series.length === 1
      ? series[0]!.name
      : `${series[0]!.name} & ${series.length - 1} more`
  return { title, labels, series }
}

export function createSheetHistory<T>(initial: T): SheetHistoryState<T> {
  return { past: [], present: initial, future: [] }
}

export function pushSheetHistory<T>(
  state: SheetHistoryState<T>,
  next: T,
): SheetHistoryState<T> {
  const past =
    state.past.length >= MAX_HISTORY
      ? [...state.past.slice(state.past.length - MAX_HISTORY + 1), state.present]
      : [...state.past, state.present]
  return { past, present: next, future: [] }
}

export function undoSheetHistory<T>(state: SheetHistoryState<T>): SheetHistoryState<T> {
  if (state.past.length === 0) return state
  const previous = state.past[state.past.length - 1]!
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  }
}

export function redoSheetHistory<T>(state: SheetHistoryState<T>): SheetHistoryState<T> {
  if (state.future.length === 0) return state
  const next = state.future[0]!
  return {
    past: [...state.past, state.present],
    present: next,
    future: state.future.slice(1),
  }
}

function parseSimpleCsv(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && csv[i + 1] === '\n') i += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function serializeSimpleCsv(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) =>
      row
        .map((val) => {
          if (
            val.includes(',') ||
            val.includes('"') ||
            val.includes('\n') ||
            val.includes('\r')
          ) {
            return `"${val.replace(/"/g, '""')}"`
          }
          return val
        })
        .join(','),
    )
    .join('\n')
}

function parseSheetDelimiterHeader(line: string): string | null {
  if (line.length > 200) return null
  const trimmed = line.trim()
  if (trimmed.length < 10 || !trimmed.startsWith('---') || !trimmed.endsWith('---')) return null
  let start = 0
  while (start < trimmed.length && trimmed[start] === '-') start += 1
  let end = trimmed.length
  while (end > start && trimmed[end - 1] === '-') end -= 1
  const inner = trimmed.slice(start, end).trim()
  if (inner.length < 6 || inner.slice(0, 6).toLowerCase() !== 'sheet:') return null
  return inner.slice(6).trim()
}

function updateGridCell(csv: string, row: number, col: number, value: string): string {
  const grid = parseSimpleCsv(csv).map((r) => [...r])
  while (grid.length <= row) grid.push([])
  const colWidth = Math.max(col + 1, grid.reduce((max, r) => Math.max(max, r.length), 0))
  const padded = grid.map((r, rIdx) => {
    const nextRow = r.length < colWidth ? [...r, ...Array<string>(colWidth - r.length).fill('')] : r
    if (rIdx !== row) return nextRow
    return nextRow.map((cell, cIdx) => (cIdx === col ? value : cell))
  })
  return serializeSimpleCsv(padded)
}

/**
 * Apply an incoming live `cell.updated` delta onto single-sheet CSV, delimited
 * multi-sheet `--- sheet: Name ---` text, or JSON workbook content while
 * strictly preserving any trailing `<!-- morehelm-sheet-style: {...} -->`.
 */
export function applySheetCellUpdatePreservingStyles(
  content: string,
  row: number,
  col: number,
  value: string,
  sheetIndex = 0,
): string {
  const safeRow = Number.isSafeInteger(row) && row >= 0 && row < 10_000 ? Math.trunc(row) : -1
  const safeCol = Number.isSafeInteger(col) && col >= 0 && col < 1_000 ? Math.trunc(col) : -1
  if (safeRow < 0 || safeCol < 0) return content

  const { body, style } = splitSheetStyleTrailer(content)
  const trimmedBody = body.trim()

  // JSON workbook format
  if (trimmedBody.startsWith('{') && trimmedBody.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedBody) as { sheets?: Array<{ name?: string; csv?: string; rows?: unknown[][] }> }
      if (parsed && Array.isArray(parsed.sheets) && parsed.sheets.length > 0) {
        const idx = Math.max(0, Math.min(sheetIndex, parsed.sheets.length - 1))
        const target = parsed.sheets[idx]
        if (target) {
          const baseCsv =
            typeof target.csv === 'string'
              ? target.csv
              : Array.isArray(target.rows)
                ? serializeSimpleCsv(target.rows.map((r) => (Array.isArray(r) ? r.map(String) : [])))
                : ''
          const nextSheets = parsed.sheets.map((s, sIdx) =>
            sIdx === idx ? { name: s.name ?? `Sheet ${sIdx + 1}`, csv: updateGridCell(baseCsv, safeRow, safeCol, value) } : s,
          )
          return attachSheetStyleTrailer(JSON.stringify({ sheets: nextSheets }, null, 2), style)
        }
      }
    } catch {
      // fall through to CSV/delimited parsing
    }
  }

  // Delimited multi-sheet (`--- sheet: Name ---`) format
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const sections: Array<{ name: string; lines: string[] }> = []
  let current: { name: string; lines: string[] } | null = null
  const preamble: string[] = []
  let hasDelimiter = false

  for (const line of lines) {
    const header = parseSheetDelimiterHeader(line)
    if (header !== null) {
      hasDelimiter = true
      if (current) sections.push(current)
      else if (preamble.some((l) => l.trim() !== '')) {
        sections.push({ name: 'Sheet 1', lines: preamble.slice() })
      }
      current = { name: header || `Sheet ${sections.length + 1}`, lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else {
      preamble.push(line)
    }
  }
  if (current) sections.push(current)

  if (hasDelimiter && sections.length > 0) {
    const idx = Math.max(0, Math.min(sheetIndex, sections.length - 1))
    const rebuilt = sections
      .map((section, sIdx) => {
        const csvBody = section.lines.join('\n').trim()
        const nextCsv = sIdx === idx ? updateGridCell(csvBody, safeRow, safeCol, value) : csvBody
        return `--- sheet: ${section.name} ---\n${nextCsv}`
      })
      .join('\n')
    return attachSheetStyleTrailer(rebuilt, style)
  }

  // Plain single-sheet CSV
  const nextBody = updateGridCell(body, safeRow, safeCol, value)
  return attachSheetStyleTrailer(nextBody, style)
}
