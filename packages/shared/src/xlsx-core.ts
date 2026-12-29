/**
 * Pure, zero-dependency OpenXML (.xlsx) workbook generator for rich sheet
 * artifacts. Runs identically in Node and browsers (no Node built-ins);
 * Node callers can wrap {@link buildZipArchive} with `zlib.deflateRawSync`
 * via `@morehelm/shared/xlsx-export`.
 *
 * Writes a standards-compliant ECMA-376 `.xlsx` archive containing:
 * - Genuine Excel `<f>` formula elements (stripping leading `=`) alongside
 *   cached evaluated `<v>` values computed by {@link evaluateSheetGrid};
 * - Typed numeric (`t="n"`), boolean (`t="b"`), formula string (`t="str"`),
 *   error (`t="e"`), and inline string (`t="inlineStr"`) cells;
 * - Bold header row styling and currency/percentage number formats;
 * - Auto-sized column widths (`<cols>`) clamped to readable bounds.
 */
import { trimChars } from './text.js'
import { parseCsv } from './artifacts.js'
import { columnIndexToLabel, evaluateSheetGrid, isSafeExcelFormula } from './sheets.js'

export interface ZipArchiveEntry {
  /** POSIX entry path inside the ZIP archive (no leading slash). */
  name: string
  /** Raw uncompressed entry bytes. */
  content: Uint8Array
}

export type RawDeflateFn = (input: Uint8Array) => Uint8Array

const TEXT_ENCODER = new TextEncoder()

/** Precomputed IEEE 802.3 CRC-32 lookup table. */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

/** Compute standard PKZIP CRC-32 over raw bytes. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Assemble a valid PKZIP archive from in-memory entries.
 * When `deflateRaw` is provided, entries are compressed with method 8
 * (DEFLATE); otherwise entries are written with method 0 (STORE).
 */
export function buildZipArchive(
  entries: readonly ZipArchiveEntry[],
  deflateRaw?: RawDeflateFn,
): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  // Deterministic DOS timestamp: 2026-01-01 00:00:00
  const dosTime = 0
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1

  for (const entry of entries) {
    const nameBytes = TEXT_ENCODER.encode(entry.name)
    const raw = entry.content
    const checksum = crc32(raw)

    let method = 0
    let payload = raw
    if (deflateRaw && raw.length > 0) {
      const compressed = deflateRaw(raw)
      if (compressed.length < raw.length) {
        method = 8
        payload = compressed
      }
    }

    // Local file header (30 bytes + filename)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lfhView = new DataView(lfh.buffer, lfh.byteOffset, lfh.byteLength)
    lfhView.setUint32(0, 0x04034b50, true) // Local file header signature
    lfhView.setUint16(4, 20, true) // Version needed to extract (2.0)
    lfhView.setUint16(6, 0x0800, true) // UTF-8 filename flag
    lfhView.setUint16(8, method, true)
    lfhView.setUint16(10, dosTime, true)
    lfhView.setUint16(12, dosDate, true)
    lfhView.setUint32(14, checksum, true)
    lfhView.setUint32(18, payload.length, true)
    lfhView.setUint32(22, raw.length, true)
    lfhView.setUint16(26, nameBytes.length, true)
    lfhView.setUint16(28, 0, true) // Extra field length
    lfh.set(nameBytes, 30)

    localParts.push(lfh, payload)

    // Central directory file header (46 bytes + filename)
    const cdh = new Uint8Array(46 + nameBytes.length)
    const cdhView = new DataView(cdh.buffer, cdh.byteOffset, cdh.byteLength)
    cdhView.setUint32(0, 0x02014b50, true) // Central file header signature
    cdhView.setUint16(4, 20, true) // Version made by
    cdhView.setUint16(6, 20, true) // Version needed to extract
    cdhView.setUint16(8, 0x0800, true) // UTF-8 filename flag
    cdhView.setUint16(10, method, true)
    cdhView.setUint16(12, dosTime, true)
    cdhView.setUint16(14, dosDate, true)
    cdhView.setUint32(16, checksum, true)
    cdhView.setUint32(20, payload.length, true)
    cdhView.setUint32(24, raw.length, true)
    cdhView.setUint16(28, nameBytes.length, true)
    cdhView.setUint16(30, 0, true) // Extra field length
    cdhView.setUint16(32, 0, true) // File comment length
    cdhView.setUint16(34, 0, true) // Disk number start
    cdhView.setUint16(36, 0, true) // Internal file attributes
    cdhView.setUint32(38, 0, true) // External file attributes
    cdhView.setUint32(42, offset, true) // Relative offset of local header
    cdh.set(nameBytes, 46)

    centralParts.push(cdh)
    offset += lfh.length + payload.length
  }

  let cdSize = 0
  for (const part of centralParts) cdSize += part.length

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer, eocd.byteOffset, eocd.byteLength)
  eocdView.setUint32(0, 0x06054b50, true) // EOCD signature
  eocdView.setUint16(4, 0, true) // Number of this disk
  eocdView.setUint16(6, 0, true) // Disk where central directory starts
  eocdView.setUint16(8, entries.length, true) // Entries on this disk
  eocdView.setUint16(10, entries.length, true) // Total entries
  eocdView.setUint32(12, cdSize, true) // Size of central directory
  eocdView.setUint32(16, offset, true) // Offset of central directory
  eocdView.setUint16(20, 0, true) // Comment length

  const totalLength = offset + cdSize + eocd.length
  const out = new Uint8Array(totalLength)
  let cursor = 0
  for (const part of localParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  for (const part of centralParts) {
    out.set(part, cursor)
    cursor += part.length
  }
  out.set(eocd, cursor)
  return out
}

/** Escape XML text/attribute content and strip illegal XML 1.0 control chars. */
function escapeXml(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    // Strip illegal XML 1.0 control characters (keep TAB=0x09, LF=0x0A, CR=0x0D).
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0xfffe ||
      code === 0xffff
    ) {
      continue
    }
    switch (code) {
      case 0x26:
        out += '&amp;'
        break
      case 0x3c:
        out += '&lt;'
        break
      case 0x3e:
        out += '&gt;'
        break
      case 0x22:
        out += '&quot;'
        break
      case 0x27:
        out += '&apos;'
        break
      default:
        out += value[i]!
    }
  }
  return out
}

/** Standard ECMA-376 Excel error literals accepted inside `<c t="e"><v>...</v></c>`. */
const STANDARD_EXCEL_ERRORS = new Set([
  '#NULL!',
  '#DIV/0!',
  '#VALUE!',
  '#REF!',
  '#NAME?',
  '#NUM!',
  '#N/A',
])

function normalizeExcelError(code: string): string {
  if (STANDARD_EXCEL_ERRORS.has(code)) return code
  if (code === '#CYCLE!') return '#REF!'
  return '#VALUE!'
}

/** Sanitize a worksheet tab title per Excel rules (max 31 chars, no `\ / ? * [ ] :`). */
export function sanitizeExcelSheetName(title?: string): string {
  const spaced = (title ?? '')
    .replace(/[\\/?*[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const cleaned = trimChars(spaced, "'")
    .slice(0, 31)
    .trim()
  return cleaned || 'Sheet1'
}

const MAX_WORKBOOK_SHEETS = 32

export interface WorkbookSheetInput {
  name: string
  rows: string[][]
}

function buildContentTypesXml(sheetCount: number): string {
  const sheetOverrides = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheetOverrides +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>'
  )
}

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>'

function buildWorkbookRelsXml(sheetCount: number): string {
  const sheetRels = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
  ).join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheetRels +
    `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>'
  )
}

/**
 * Minimal valid SpreadsheetML styles:
 *  - s="0": default
 *  - s="1": bold shaded header row (#EEF2F7 fill + #CBD5E1 bottom border)
 *  - s="2": currency ($#,##0.00)
 *  - s="3": percentage (0.00%)
 */
const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="2">' +
  '<numFmt numFmtId="164" formatCode="$#,##0.00"/>' +
  '<numFmt numFmtId="165" formatCode="0.00%"/>' +
  '</numFmts>' +
  '<fonts count="2">' +
  '<font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
  '</fonts>' +
  '<fills count="3">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF2F7"/><bgColor indexed="64"/></patternFill></fill>' +
  '</fills>' +
  '<borders count="2">' +
  '<border><left/><right/><top/><bottom/><diagonal/></border>' +
  '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
  '</borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

function buildWorkbookXml(sheetNames: readonly string[]): string {
  const sheetNodes = sheetNames
    .map(
      (name, idx) =>
        `<sheet name="${escapeXml(name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
    )
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<workbookPr/>' +
    `<sheets>${sheetNodes}</sheets>` +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    '</workbook>'
  )
}

function deduplicateSheetNames(rawNames: readonly string[]): string[] {
  const used = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < rawNames.length; i += 1) {
    const base = sanitizeExcelSheetName(rawNames[i] || `Sheet${i + 1}`)
    let candidate = base
    let suffix = 2
    while (used.has(candidate.toLowerCase())) {
      const tag = ` (${suffix})`
      candidate = `${base.slice(0, Math.max(1, 31 - tag.length)).trim()}${tag}`
      suffix += 1
    }
    used.add(candidate.toLowerCase())
    out.push(candidate)
  }
  return out
}

/** Linear marker parser for `--- sheet: Name ---` or `=== sheet: Name ===` lines. */
function parseSheetDelimiterLine(line: string): string | null {
  const trimmed = line.trim()
  if (trimmed.length < 12 || trimmed.length > 160) return null
  let marker: '-' | '=' | null = null
  if (trimmed.startsWith('---') && trimmed.endsWith('---')) marker = '-'
  else if (trimmed.startsWith('===') && trimmed.endsWith('===')) marker = '='
  if (!marker) return null
  const inner = trimChars(trimmed, marker).trim()
  if (inner.length < 6) return null
  const lower = inner.toLowerCase()
  if (!lower.startsWith('sheet:')) return null
  const name = inner.slice(6).trim()
  return name.length > 0 ? name : null
}

/**
 * Parse a sheet artifact payload into one or more named worksheets.
 * Supports:
 *  1. JSON multi-sheet workbook `{ sheets: [{ name, csv?, rows? }] }`
 *  2. Delimited multi-sheet CSV (`--- sheet: Revenue ---` / `=== sheet: Costs ===`)
 *  3. Standard single-sheet CSV
 */
export function parseWorkbookSheets(
  content: string,
  defaultTitle?: string,
): WorkbookSheetInput[] {
  const trimmed = content.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { sheets?: unknown }
      if (Array.isArray(parsed?.sheets) && parsed.sheets.length > 0) {
        const collected: WorkbookSheetInput[] = []
        for (const item of parsed.sheets.slice(0, MAX_WORKBOOK_SHEETS)) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          const rec = item as { name?: unknown; csv?: unknown; rows?: unknown }
          const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `Sheet${collected.length + 1}`
          let rows: string[][] = []
          if (typeof rec.csv === 'string') {
            rows = parseCsv(rec.csv)
          } else if (Array.isArray(rec.rows)) {
            rows = rec.rows
              .filter((r): r is unknown[] => Array.isArray(r))
              .map((r) => r.map((cell) => (cell === null || cell === undefined ? '' : String(cell))))
          }
          collected.push({ name, rows })
        }
        if (collected.length > 0) {
          const names = deduplicateSheetNames(collected.map((s) => s.name))
          return collected.map((s, i) => ({ name: names[i]!, rows: s.rows }))
        }
      }
    } catch {
      // Fall through to CSV / delimited sheet parsing.
    }
  }

  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const sections: Array<{ name: string; lines: string[] }> = []
  let current: { name: string; lines: string[] } | null = null
  let foundDelimiter = false

  for (const line of lines) {
    const headerName = parseSheetDelimiterLine(line)
    if (headerName !== null) {
      foundDelimiter = true
      if (sections.length >= MAX_WORKBOOK_SHEETS) break
      current = { name: headerName, lines: [] }
      sections.push(current)
      continue
    }
    if (current) {
      current.lines.push(line)
    } else if (line.trim().length > 0) {
      current = { name: defaultTitle || 'Sheet1', lines: [line] }
      sections.push(current)
    }
  }

  if (foundDelimiter && sections.length > 0) {
    const names = deduplicateSheetNames(sections.map((s) => s.name))
    return sections.map((s, i) => ({
      name: names[i]!,
      rows: parseCsv(s.lines.join('\n')),
    }))
  }

  return [
    {
      name: sanitizeExcelSheetName(defaultTitle),
      rows: parseCsv(content),
    },
  ]
}

function buildWorksheetXml(rows: string[][], tabSelected: boolean): string {
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const evaluated = evaluateSheetGrid(rows, colCount)

  // Compute auto-sized column widths (Excel width unit ~= average digit width).
  const colWidths = new Array<number>(Math.max(colCount, 1)).fill(10)
  for (let r = 0; r < evaluated.length; r += 1) {
    const row = evaluated[r]!
    for (let c = 0; c < colCount; c += 1) {
      const cell = row[c]
      if (!cell) continue
      const visible = cell.display || cell.raw
      const longestLine = visible
        .split(/\r?\n/)
        .reduce((best, line) => Math.max(best, line.length), 0)
      const desired = Math.min(50, Math.max(10, longestLine + 3))
      if (desired > colWidths[c]!) colWidths[c] = desired
    }
  }

  const lastCol = columnIndexToLabel(Math.max(0, colCount - 1)) || 'A'
  const lastRow = Math.max(1, evaluated.length)
  const dimensionRef = `A1:${lastCol}${lastRow}`

  const colsXml = colWidths
    .map(
      (width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width.toFixed(1)}" customWidth="1"/>`,
    )
    .join('')

  const rowXmlParts: string[] = []
  for (let r = 0; r < evaluated.length; r += 1) {
    const evalRow = evaluated[r]!
    const rowNum = r + 1
    const isHeaderRow = r === 0
    const cellXmlParts: string[] = []

    for (let c = 0; c < colCount; c += 1) {
      const cell = evalRow[c]
      if (!cell) continue
      const raw = cell.raw
      const trimmed = raw.trim()
      if (trimmed.length === 0 && raw.length === 0) continue

      const ref = `${columnIndexToLabel(c)}${rowNum}`

      if (cell.isFormula) {
        const formulaExpr = trimmed.slice(1).trim()
        const styleAttr = isHeaderRow ? ' s="1"' : ''
        if (!isSafeExcelFormula(formulaExpr)) {
          // Unsafe / non-allowlisted formula: emit strictly as inert inlineStr text (never <f>).
          const needsPreserve = /^\s|\s$|\n|\t/.test(raw)
          const spaceAttr = needsPreserve ? ' xml:space="preserve"' : ''
          cellXmlParts.push(
            `<c r="${ref}" t="inlineStr"${styleAttr}><is><t${spaceAttr}>${escapeXml(raw)}</t></is></c>`,
          )
          continue
        }
        if (cell.error !== null) {
          cellXmlParts.push(
            `<c r="${ref}" t="e"${styleAttr}><f>${escapeXml(formulaExpr)}</f><v>${escapeXml(normalizeExcelError(cell.error))}</v></c>`,
          )
        } else if (cell.numeric !== null && Number.isFinite(cell.numeric)) {
          cellXmlParts.push(
            `<c r="${ref}" t="n"${styleAttr}><f>${escapeXml(formulaExpr)}</f><v>${cell.numeric}</v></c>`,
          )
        } else if (cell.display === 'TRUE' || cell.display === 'FALSE') {
          cellXmlParts.push(
            `<c r="${ref}" t="b"${styleAttr}><f>${escapeXml(formulaExpr)}</f><v>${cell.display === 'TRUE' ? '1' : '0'}</v></c>`,
          )
        } else {
          cellXmlParts.push(
            `<c r="${ref}" t="str"${styleAttr}><f>${escapeXml(formulaExpr)}</f><v>${escapeXml(cell.display)}</v></c>`,
          )
        }
        continue
      }

      if (!isHeaderRow && cell.numeric !== null && Number.isFinite(cell.numeric)) {
        const styleIdx = trimmed.startsWith('$')
          ? ' s="2"'
          : trimmed.endsWith('%')
            ? ' s="3"'
            : ''
        cellXmlParts.push(`<c r="${ref}" t="n"${styleIdx}><v>${cell.numeric}</v></c>`)
        continue
      }

      if (!isHeaderRow && (trimmed.toUpperCase() === 'TRUE' || trimmed.toUpperCase() === 'FALSE')) {
        cellXmlParts.push(
          `<c r="${ref}" t="b"><v>${trimmed.toUpperCase() === 'TRUE' ? '1' : '0'}</v></c>`,
        )
        continue
      }

      const styleAttr = isHeaderRow ? ' s="1"' : ''
      const needsPreserve = /^\s|\s$|\n|\t/.test(raw)
      const spaceAttr = needsPreserve ? ' xml:space="preserve"' : ''
      cellXmlParts.push(
        `<c r="${ref}" t="inlineStr"${styleAttr}><is><t${spaceAttr}>${escapeXml(raw)}</t></is></c>`,
      )
    }

    if (cellXmlParts.length > 0) {
      rowXmlParts.push(`<row r="${rowNum}">${cellXmlParts.join('')}</row>`)
    }
  }

  const freezePaneXml =
    evaluated.length > 1
      ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
      : ''
  const tabAttr = tabSelected ? ' tabSelected="1"' : ''

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="${dimensionRef}"/>` +
    `<sheetViews><sheetView${tabAttr} workbookViewId="0">${freezePaneXml}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowXmlParts.join('')}</sheetData>` +
    '</worksheet>'
  )
}

/** Build the OpenXML archive entries for a single- or multi-sheet artifact. */
export function buildSheetXlsxEntries(csvContent: string, sheetTitle?: string): ZipArchiveEntry[] {
  const sheets = parseWorkbookSheets(csvContent, sheetTitle)
  const sheetNames = sheets.map((s) => s.name)
  const entries: ZipArchiveEntry[] = [
    { name: '[Content_Types].xml', content: TEXT_ENCODER.encode(buildContentTypesXml(sheets.length)) },
    { name: '_rels/.rels', content: TEXT_ENCODER.encode(ROOT_RELS_XML) },
    { name: 'xl/workbook.xml', content: TEXT_ENCODER.encode(buildWorkbookXml(sheetNames)) },
    { name: 'xl/_rels/workbook.xml.rels', content: TEXT_ENCODER.encode(buildWorkbookRelsXml(sheets.length)) },
    { name: 'xl/styles.xml', content: TEXT_ENCODER.encode(STYLES_XML) },
  ]
  for (let i = 0; i < sheets.length; i += 1) {
    entries.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      content: TEXT_ENCODER.encode(buildWorksheetXml(sheets[i]!.rows, i === 0)),
    })
  }
  return entries
}

/**
 * Build a valid `.xlsx` workbook as `Uint8Array` (browser- and Node-safe).
 * Pass a raw-DEFLATE compressor (e.g. `zlib.deflateRawSync`) for compressed
 * entries; omitting it produces a valid stored-entry `.xlsx` archive.
 */
export function buildSheetXlsxBytes(
  csvContent: string,
  sheetTitle?: string,
  deflateRaw?: RawDeflateFn,
): Uint8Array {
  return buildZipArchive(buildSheetXlsxEntries(csvContent, sheetTitle), deflateRaw)
}
