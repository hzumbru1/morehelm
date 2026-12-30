import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { evaluateSheetGrid } from '../packages/shared/src/sheets.ts'
import { parseMultiSheetWorkbook } from '../apps/web/src/multi-sheet.ts'
import {
  applySheetCellUpdatePreservingStyles,
  applyStyleToRange,
  attachSheetStyleTrailer,
  clearStyleInRange,
  createSheetHistory,
  extractChartFromRange,
  formatCellDisplayValue,
  parseTsvClipboard,
  pushSheetHistory,
  redoSheetHistory,
  serializeRangeToTsv,
  shiftStylesOnColDelete,
  shiftStylesOnRowDelete,
  splitSheetStyleTrailer,
  undoSheetHistory,
  type SheetWorkbookStyleMeta,
} from '../apps/web/src/rich-sheet-model.ts'

const EDITOR_TSX = fileURLToPath(
  new URL('../apps/web/src/components/RichSheetEditor.tsx', import.meta.url),
)
const SHEET_CSS = fileURLToPath(
  new URL('../apps/web/src/styles/office-sheet.css', import.meta.url),
)

test('plain CSV and multi-sheet CSV round-trip without metadata trailer when unstyled', () => {
  const plain = 'Item,Qty,Price\nWidget,3,19.5\nTotal,=SUM(B2:B2),=B2*C2'
  const { body, style } = splitSheetStyleTrailer(plain)
  assert.equal(body, plain)
  assert.deepEqual(style, { v: 1, sheets: {} })
  assert.equal(attachSheetStyleTrailer(body, style), plain)
})

test('styled workbook trailer attaches cleanly, parses back, and strips before multi-sheet CSV parsing', () => {
  const rawBody = [
    '--- sheet: Revenue ---',
    'Region,Q1,Growth',
    'North,12500,0.185',
    'Total,=SUM(B2:B2),=C2',
    '--- sheet: Notes ---',
    'Owner,Date',
    'Alice,2026-04-15',
  ].join('\n')

  let style: SheetWorkbookStyleMeta = { v: 1, sheets: {} }
  style = applyStyleToRange(
    style,
    0,
    { r0: 1, r1: 2, c0: 1, c1: 1 },
    { bold: true, numFmt: 'currency', decimals: 2, textColor: 'green', fillColor: 'green', align: 'right' },
  )
  style = applyStyleToRange(
    style,
    0,
    { r0: 1, r1: 2, c0: 2, c1: 2 },
    { numFmt: 'percent', decimals: 1, fontFamily: 'mono' },
  )
  style.sheets['0'] = { ...style.sheets['0'], freezeHeader: false, colWidths: { '0': 210, '1': 160 } }

  const serialized = attachSheetStyleTrailer(rawBody, style)
  assert.match(serialized, /<!-- morehelm-sheet-style: \{/)

  // splitSheetStyleTrailer strips cleanly
  const split = splitSheetStyleTrailer(serialized)
  assert.equal(split.body, rawBody)
  assert.equal(split.style.sheets['0']?.freezeHeader, false)
  assert.equal(split.style.sheets['0']?.colWidths?.['0'], 210)
  assert.equal(split.style.sheets['0']?.cells?.['B2']?.numFmt, 'currency')
  assert.equal(split.style.sheets['0']?.cells?.['C3']?.numFmt, 'percent')

  // parseMultiSheetWorkbook must NOT leak the trailer comment into the last CSV cell
  const wb = parseMultiSheetWorkbook(serialized, 'Fallback')
  assert.equal(wb.sheets.length, 2)
  assert.equal(wb.sheets[1]!.name, 'Notes')
  assert.doesNotMatch(wb.sheets[1]!.csv, /morehelm-sheet-style/)
  assert.equal(wb.sheets[1]!.csv, 'Owner,Date\nAlice,2026-04-15')
})

test('splitSheetStyleTrailer runs in linear time on pathological inputs', () => {
  const huge = 'a,b\n' + '<!-- morehelm-sheet-style: '.repeat(1500) + '1,2'
  const start = performance.now()
  const res = splitSheetStyleTrailer(huge)
  const elapsed = performance.now() - start
  assert.equal(res.body, huge)
  assert.ok(elapsed < 100, `expected < 100ms, got ${elapsed.toFixed(1)}ms`)
})

test('formatCellDisplayValue formats currency, percent, number, and date non-destructively', () => {
  assert.equal(formatCellDisplayValue('1234.5', 1234.5, { numFmt: 'currency', decimals: 2 }), '$1,234.50')
  assert.equal(formatCellDisplayValue('-42', -42, { numFmt: 'currency', decimals: 0 }), '-$42')
  assert.equal(formatCellDisplayValue('0.256', 0.256, { numFmt: 'percent', decimals: 1 }), '25.6%')
  assert.equal(formatCellDisplayValue('12345.678', 12345.678, { numFmt: 'number', decimals: 2 }), '12,345.68')
  assert.equal(formatCellDisplayValue('2026-04-15', null, { numFmt: 'date' }), '2026-04-15')
  // Non-numeric text stays untouched
  assert.equal(formatCellDisplayValue('North', null, { numFmt: 'currency', decimals: 2 }), 'North')
  // Auto leaves original display untouched
  assert.equal(formatCellDisplayValue('1234.5', 1234.5, { numFmt: 'auto' }), '1234.5')
})

test('clearStyleInRange and row/column delete shifting preserve cell style alignment', () => {
  let meta: SheetWorkbookStyleMeta = { v: 1, sheets: {} }
  meta = applyStyleToRange(meta, 0, { r0: 0, r1: 2, c0: 0, c1: 2 }, { bold: true, textColor: 'blue' })
  meta.sheets['0']!.colWidths = { '0': 140, '1': 180, '2': 220 }

  meta = clearStyleInRange(meta, 0, { r0: 0, r1: 0, c0: 0, c1: 0 })
  assert.equal(meta.sheets['0']?.cells?.['A1'], undefined)
  assert.equal(meta.sheets['0']?.cells?.['B1']?.bold, true)

  // Deleting row 1 (0-based index 1 = Excel row 2) shifts row 3 -> row 2
  const afterRowDel = shiftStylesOnRowDelete(meta, 0, 1)
  assert.equal(afterRowDel.sheets['0']?.cells?.['A3'], undefined)
  assert.equal(afterRowDel.sheets['0']?.cells?.['A2']?.bold, true)

  // Deleting col 1 (B) shifts col C -> col B and shifts colWidths['2'] -> colWidths['1']
  const afterColDel = shiftStylesOnColDelete(afterRowDel, 0, 1)
  assert.equal(afterColDel.sheets['0']?.cells?.['C2'], undefined)
  assert.equal(afterColDel.sheets['0']?.cells?.['B2']?.textColor, 'blue')
  assert.equal(afterColDel.sheets['0']?.colWidths?.['1'], 220)
  assert.equal(afterColDel.sheets['0']?.colWidths?.['2'], undefined)
})

test('multi-cell TSV copy/paste and Range -> Chart extraction work on formula grids', () => {
  const rows = [
    ['Quarter', 'Revenue', 'Profit'],
    ['Q1', '120', '=B2*0.25'],
    ['Q2', '180', '=B3*0.3'],
    ['Q3', '240', '=B4*0.35'],
  ]
  const tsv = serializeRangeToTsv(rows, { r0: 0, r1: 2, c0: 0, c1: 2 })
  assert.equal(tsv, 'Quarter\tRevenue\tProfit\nQ1\t120\t=B2*0.25\nQ2\t180\t=B3*0.3')
  assert.deepEqual(parseTsvClipboard(tsv), rows.slice(0, 3))

  const evaluated = evaluateSheetGrid(rows, 3)
  const chart = extractChartFromRange(rows, evaluated, { r0: 0, r1: 3, c0: 0, c1: 2 })
  assert.ok(chart, 'expected valid chart dataset')
  assert.deepEqual(chart!.labels, ['Q1', 'Q2', 'Q3'])
  assert.equal(chart!.series.length, 2)
  assert.equal(chart!.series[0]!.name, 'Revenue')
  assert.deepEqual(chart!.series[0]!.values, [120, 180, 240])
  assert.equal(chart!.series[1]!.name, 'Profit')
  assert.deepEqual(chart!.series[1]!.values, [30, 54, 84])
})

test('SheetHistory supports undo/redo across both cell edits and style mutations', () => {
  const snap0 = { csv: 'A,B\n1,2', style: { v: 1 as const, sheets: {} } }
  const snap1 = {
    csv: 'A,B\n1,2',
    style: applyStyleToRange(snap0.style, 0, { r0: 1, r1: 1, c0: 0, c1: 0 }, { bold: true }),
  }
  const snap2 = { csv: 'A,B\n99,2', style: snap1.style }

  let h = createSheetHistory(snap0)
  h = pushSheetHistory(h, snap1)
  h = pushSheetHistory(h, snap2)
  assert.equal(h.present.csv, 'A,B\n99,2')

  h = undoSheetHistory(h)
  assert.equal(h.present.csv, 'A,B\n1,2')
  assert.equal(h.present.style.sheets['0']?.cells?.['A2']?.bold, true)

  h = undoSheetHistory(h)
  assert.equal(h.present.style.sheets['0']?.cells?.['A2'], undefined)

  h = redoSheetHistory(h)
  assert.equal(h.present.style.sheets['0']?.cells?.['A2']?.bold, true)
})

test('RichSheetEditor and office-sheet.css follow UI guardrails (no hex in TSX, Wave 1 Popover, resize & chart)', () => {
  const tsx = readFileSync(EDITOR_TSX, 'utf8')
  const css = readFileSync(SHEET_CSS, 'utf8')

  assert.match(tsx, /import\s+['"]\.\.\/styles\/office-sheet\.css['"]/)
  assert.match(tsx, /Popover/)
  assert.match(tsx, /Range\s*→\s*Chart|Chart/)
  assert.match(tsx, /onCopy|navigator\.clipboard/)
  assert.match(tsx, /onPaste/)
  assert.match(tsx, /onPointerDown/)
  assert.doesNotMatch(tsx, /style=\{\{[^}]*#[0-9a-fA-F]{3,8}/, 'no hardcoded hex colors in JSX style')
  assert.doesNotMatch(tsx, /style=\{\{[^}]*zIndex/, 'no inline zIndex in JSX style')
  assert.doesNotMatch(tsx, /style=\{\{[^}]*borderRadius/, 'no inline borderRadius in JSX style')
  assert.match(css, /\.rs-ribbon/)
  assert.match(css, /\.rs-chart-card/)
  assert.match(css, /\.rs-col-resizer/)
})

test('applySheetCellUpdatePreservingStyles keeps style trailer and multi-sheet tabs intact on live cell.updated', () => {
  let style: SheetWorkbookStyleMeta = { v: 1, sheets: {} }
  style = applyStyleToRange(
    style,
    0,
    { r0: 1, r1: 1, c0: 1, c1: 1 },
    { bold: true, numFmt: 'currency', decimals: 2, textColor: 'green' },
  )
  style.sheets['0'] = { ...style.sheets['0'], colWidths: { '0': 190 }, freezeHeader: false }

  const singleStyled = attachSheetStyleTrailer('Item,Cost\nWidget,100', style)
  const updatedSingle = applySheetCellUpdatePreservingStyles(singleStyled, 1, 1, '250')
  const splitSingle = splitSheetStyleTrailer(updatedSingle)
  assert.equal(splitSingle.body, 'Item,Cost\nWidget,250')
  assert.equal(splitSingle.style.sheets['0']?.cells?.['B2']?.numFmt, 'currency')
  assert.equal(splitSingle.style.sheets['0']?.cells?.['B2']?.bold, true)
  assert.equal(splitSingle.style.sheets['0']?.colWidths?.['0'], 190)
  assert.equal(splitSingle.style.sheets['0']?.freezeHeader, false)

  const multiStyled = attachSheetStyleTrailer(
    '--- sheet: Q1 ---\nA,B\n1,2\n--- sheet: Q2 ---\nX,Y\n9,10',
    style,
  )
  const updatedMulti = applySheetCellUpdatePreservingStyles(multiStyled, 1, 0, '42', 1)
  const splitMulti = splitSheetStyleTrailer(updatedMulti)
  const wb = parseMultiSheetWorkbook(splitMulti.body)
  assert.equal(wb.sheets.length, 2)
  assert.equal(wb.sheets[0]?.csv, 'A,B\n1,2')
  assert.equal(wb.sheets[1]?.csv, 'X,Y\n42,10')
  assert.equal(splitMulti.style.sheets['0']?.cells?.['B2']?.numFmt, 'currency')
})

test('Artifacts and ArtifactLibrary preserve sheet style trailers and ignore self-echoed cell.updated resets', () => {
  const artifactsSrc = readFileSync(
    fileURLToPath(new URL('../apps/web/src/components/Artifacts.tsx', import.meta.url)),
    'utf8',
  )
  const librarySrc = readFileSync(
    fileURLToPath(new URL('../apps/web/src/components/ArtifactLibrary.tsx', import.meta.url)),
    'utf8',
  )
  assert.match(artifactsSrc, /applySheetCellUpdatePreservingStyles/)
  assert.match(librarySrc, /applySheetCellUpdatePreservingStyles/)
  assert.match(artifactsSrc, /frame\.clientId === collabClientIdRef\.current && !frame\.isAi/)
  assert.match(librarySrc, /frame\.clientId === collabClientIdRef\.current && !frame\.isAi/)
})
