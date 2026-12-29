/**
 * Pure multi-sheet workbook parser and serializer for spreadsheet artifacts.
 *
 * Supports:
 * 1. Plain single-sheet CSV (round-trips byte-for-byte with zero delimiter overhead).
 * 2. Delimited multi-sheet text (`--- sheet: SheetName ---` headers matching server `.xlsx` export).
 * 3. JSON workbooks (`{ "sheets": [{ "name": "...", "csv": "..." }] }` or `{ "rows": [[...]] }`).
 *
 * Linear-time line scanning only (zero backtracking regexes) and zero runtime
 * package dependencies so browser builds and Node test runners both import directly.
 */

export type MultiSheetWorkbookFormat = 'single' | 'delimited' | 'json'

export interface MultiSheetTab {
  name: string
  csv: string
}

export interface MultiSheetWorkbook {
  format: MultiSheetWorkbookFormat
  sheets: MultiSheetTab[]
}

const MAX_SHEET_NAME_LEN = 31
const MAX_MARKER_LINE_LEN = 200

/** Sanitize a spreadsheet tab name for Excel compatibility (<= 31 chars, no invalid chars). */
export function sanitizeSheetTabName(raw: string | null | undefined, fallbackIndex = 0): string {
  const source = typeof raw === 'string' ? raw : ''
  const cleaned = source
    .replace(/[\u0000-\u001f:\\/?*[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SHEET_NAME_LEN)
    .trim()
  return cleaned || `Sheet ${fallbackIndex + 1}`
}

function makeUniqueSheetName(desired: string, used: Set<string>, index: number): string {
  const base = sanitizeSheetTabName(desired, index)
  const key = base.toLowerCase()
  if (!used.has(key)) {
    used.add(key)
    return base
  }
  for (let suffix = 2; suffix < 999; suffix += 1) {
    const tag = ` (${suffix})`
    const candidate = `${base.slice(0, Math.max(1, MAX_SHEET_NAME_LEN - tag.length))}${tag}`
    const candidateKey = candidate.toLowerCase()
    if (!used.has(candidateKey)) {
      used.add(candidateKey)
      return candidate
    }
  }
  const fallback = `Sheet ${index + 1}`
  used.add(fallback.toLowerCase())
  return fallback
}

function serializeCsvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  if (
    text.includes(',') ||
    text.includes('"') ||
    text.includes('\n') ||
    text.includes('\r')
  ) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function serializeCsvRows(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map(serializeCsvCell).join(',')).join('\n')
}

/**
 * Linear-time detector for `--- sheet: Name ---` delimiter lines.
 * Rejects excessively long lines in O(1) to guarantee ReDoS safety.
 */
function parseSheetDelimiterLine(line: string): string | null {
  if (line.length > MAX_MARKER_LINE_LEN) return null
  const trimmed = line.trim()
  if (trimmed.length < 10) return null
  if (!trimmed.startsWith('---') || !trimmed.endsWith('---')) return null

  let start = 0
  while (start < trimmed.length && trimmed[start] === '-') start += 1
  let end = trimmed.length
  while (end > start && trimmed[end - 1] === '-') end -= 1

  const inner = trimmed.slice(start, end).trim()
  if (inner.length < 6) return null
  if (inner.slice(0, 6).toLowerCase() !== 'sheet:') return null
  return inner.slice(6).trim()
}

function trimEdgeBlankLines(lines: string[]): string {
  let first = 0
  let last = lines.length - 1
  while (first <= last && lines[first]!.trim() === '') first += 1
  while (last >= first && lines[last]!.trim() === '') last -= 1
  if (first > last) return ''
  return lines.slice(first, last + 1).join('\n')
}

function tryParseJsonWorkbook(content: string): MultiSheetWorkbook | null {
  const trimmed = content.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rawSheets = (parsed as { sheets?: unknown }).sheets
  if (!Array.isArray(rawSheets) || rawSheets.length === 0) return null

  const used = new Set<string>()
  const sheets: MultiSheetTab[] = []
  for (let idx = 0; idx < rawSheets.length; idx += 1) {
    const entry = rawSheets[idx]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as { name?: unknown; csv?: unknown; rows?: unknown }
    const name = makeUniqueSheetName(
      typeof rec.name === 'string' ? rec.name : `Sheet ${idx + 1}`,
      used,
      idx,
    )
    let csv = ''
    if (typeof rec.csv === 'string') {
      csv = rec.csv
    } else if (Array.isArray(rec.rows)) {
      const normalizedRows = rec.rows.filter((r): r is unknown[] => Array.isArray(r))
      csv = serializeCsvRows(normalizedRows)
    }
    sheets.push({ name, csv })
  }
  if (sheets.length === 0) return null
  return { format: 'json', sheets }
}

const SHEET_STYLE_PREFIX = '<!-- morehelm-sheet-style:'
const SHEET_STYLE_SUFFIX = '-->'

/** Linear-time strip of an optional trailing `<!-- morehelm-sheet-style: {...} -->` block. */
function stripTrailingSheetStyleComment(content: string): string {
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
  if (end < SHEET_STYLE_PREFIX.length + SHEET_STYLE_SUFFIX.length) return content
  if (content.slice(end - SHEET_STYLE_SUFFIX.length, end) !== SHEET_STYLE_SUFFIX) return content
  const start = content.lastIndexOf(SHEET_STYLE_PREFIX, end - SHEET_STYLE_SUFFIX.length)
  if (start === -1) return content
  const inner = content
    .slice(start + SHEET_STYLE_PREFIX.length, end - SHEET_STYLE_SUFFIX.length)
    .trim()
  if (!inner.startsWith('{') || !inner.endsWith('}')) return content
  try {
    const parsed = JSON.parse(inner) as { v?: unknown; sheets?: unknown }
    if (parsed?.v !== 1 || typeof parsed.sheets !== 'object' || parsed.sheets === null) {
      return content
    }
  } catch {
    return content
  }
  let bodyEnd = start
  if (bodyEnd > 0 && content[bodyEnd - 1] === '\n') bodyEnd -= 1
  if (bodyEnd > 0 && content[bodyEnd - 1] === '\r') bodyEnd -= 1
  return content.slice(0, bodyEnd)
}

/**
 * Parse spreadsheet artifact content into a multi-sheet workbook structure.
 * Plain single-sheet CSV always produces `{ format: 'single', sheets: [{ name, csv }] }`.
 */
export function parseMultiSheetWorkbook(
  rawContent: string,
  fallbackName?: string,
): MultiSheetWorkbook {
  const content = stripTrailingSheetStyleComment(rawContent)
  const jsonWb = tryParseJsonWorkbook(content)
  if (jsonWb) return jsonWb

  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  const sections: Array<{ rawName: string; lines: string[] }> = []
  let current: { rawName: string; lines: string[] } | null = null
  const preamble: string[] = []
  let foundMarker = false

  for (const line of lines) {
    const markerName = parseSheetDelimiterLine(line)
    if (markerName !== null) {
      foundMarker = true
      if (current) {
        sections.push(current)
      } else if (preamble.some((item) => item.trim() !== '')) {
        sections.push({ rawName: fallbackName || 'Sheet 1', lines: preamble.slice() })
      }
      current = { rawName: markerName, lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else {
      preamble.push(line)
    }
  }

  if (current) sections.push(current)

  if (!foundMarker || sections.length === 0) {
    return {
      format: 'single',
      sheets: [
        {
          name: sanitizeSheetTabName(fallbackName, 0),
          csv: content,
        },
      ],
    }
  }

  const used = new Set<string>()
  const sheets: MultiSheetTab[] = sections.map((section, idx) => ({
    name: makeUniqueSheetName(section.rawName, used, idx),
    csv: trimEdgeBlankLines(section.lines),
  }))

  return { format: 'delimited', sheets }
}

/** Serialize a multi-sheet workbook back to artifact storage text. */
export function serializeMultiSheetWorkbook(workbook: MultiSheetWorkbook): string {
  if (workbook.sheets.length === 0) return ''
  if (workbook.format === 'single' && workbook.sheets.length === 1) {
    return workbook.sheets[0]!.csv
  }
  if (workbook.format === 'json') {
    return JSON.stringify(
      {
        sheets: workbook.sheets.map((sheet) => ({
          name: sheet.name,
          csv: sheet.csv,
        })),
      },
      null,
      2,
    )
  }
  return workbook.sheets
    .map((sheet) => `--- sheet: ${sheet.name} ---\n${sheet.csv}`)
    .join('\n')
}

/** Return a new workbook with the CSV of one sheet tab replaced. */
export function replaceSheetInWorkbook(
  workbook: MultiSheetWorkbook,
  sheetIndex: number,
  nextCsv: string,
): MultiSheetWorkbook {
  const clamped = Math.max(0, Math.min(sheetIndex, workbook.sheets.length - 1))
  return {
    format: workbook.format,
    sheets: workbook.sheets.map((sheet, idx) =>
      idx === clamped ? { ...sheet, csv: nextCsv } : sheet,
    ),
  }
}

/** Add a new empty tab to a workbook, promoting single-sheet CSV to delimited multi-sheet format. */
export function addSheetToWorkbook(
  workbook: MultiSheetWorkbook,
  desiredName?: string,
  initialCsv = 'Column A,Column B\n,',
): MultiSheetWorkbook {
  const used = new Set(workbook.sheets.map((s) => s.name.toLowerCase()))
  const nextName = makeUniqueSheetName(
    desiredName || `Sheet ${workbook.sheets.length + 1}`,
    used,
    workbook.sheets.length,
  )
  return {
    format: workbook.format === 'json' ? 'json' : 'delimited',
    sheets: [...workbook.sheets, { name: nextName, csv: initialCsv }],
  }
}
