/**
 * Rendered exports for stored rich artifacts (see docs/artifacts.md).
 *
 * PDF (documents and slides) is generated with pdfkit and DOCX
 * (documents) with the docx library, both from the artifact's stored
 * markdown via the small block parser below — the same block subset
 * the web renderer shows (headings, paragraphs, lists, quotes, code,
 * tables), so the export cannot contain content the app itself would
 * not render. Inline markup is flattened to styled runs (docx) or
 * plain text (PDF); links keep their URL in parentheses in PDF so an
 * export never silently drops where a link pointed.
 */
import { deflateRawSync } from 'node:zlib'
import PDFDocument from 'pdfkit'
import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import {
  isMarkdownFenceClose,
  isSafeExcelFormula,
  matchMarkdownFence,
  parseCsv,
  serializeCsv,
  splitMarkdownTableRow,
  splitSlides,
  type MarkdownFence,
} from '@morehelm/shared'
import {
  buildSheetXlsxBuffer,
  buildZipArchive,
  parseWorkbookSheets,
  type ZipArchiveEntry,
} from '@morehelm/shared/xlsx-export'
import {
  buildStyledDocxRuns,
  docxAlignment,
  parseDocxStyleDocument,
  pxToDocxHalfPoints,
  takeDocxStyledBlocks,
} from './office-doc-docx.js'

/* ------------------------------------------------------------ blocks -- */

export type MdBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'code'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'table'; header: string[]; rows: string[][] }
  | { type: 'hr' }

const TABLE_SEPARATOR_CHARS_RE = /^[\s:|-]+$/
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})$/

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.length > 0 && trimmed.includes('-') && TABLE_SEPARATOR_CHARS_RE.test(trimmed)
}

function isHorizontalRuleLine(line: string): boolean {
  return HR_RE.test(line.trim())
}

/** Line-based markdown block parser (the web renderer's subset + tables). */
export function parseMarkdownBlocks(source: string): MdBlock[] {
  const lines = source.split('\n')
  const blocks: MdBlock[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let quote: string[] = []
  let code: string[] | null = null
  let codeFence: MarkdownFence | null = null

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', text: paragraph.join(' ') })
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push({ type: 'list', ordered: list.ordered, items: list.items })
      list = null
    }
  }
  const flushQuote = () => {
    if (quote.length > 0) {
      blocks.push({ type: 'quote', text: quote.join(' ') })
      quote = []
    }
  }
  const flushAll = () => {
    flushParagraph()
    flushList()
    flushQuote()
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (code !== null) {
      // Fences follow the shared rule (same char, >= opener length, no
      // info string): a fence line inside a code block — the other
      // marker char, a shorter run, one carrying an info string — is
      // code content, not the end of the block. This parser once closed
      // on any ``` / ~~~ line, mangling documents whose code blocks
      // contain fence lines while the panel rendered them correctly.
      if (codeFence && isMarkdownFenceClose(line, codeFence.char, codeFence.length)) {
        blocks.push({ type: 'code', text: code.join('\n') })
        code = null
        codeFence = null
      } else {
        code.push(line)
      }
      continue
    }
    const fence = matchMarkdownFence(line)
    if (fence) {
      flushAll()
      code = []
      codeFence = fence
      continue
    }
    // Pipe table: a row line followed by a dash separator line.
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      flushAll()
      const header = splitMarkdownTableRow(line)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        rows.push(splitMarkdownTableRow(lines[i]!))
        i++
      }
      i--
      blocks.push({ type: 'table', header, rows })
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      flushAll()
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
      continue
    }
    if (isHorizontalRuleLine(line)) {
      flushAll()
      blocks.push({ type: 'hr' })
      continue
    }
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line)
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line)
    if (bullet || numbered) {
      flushParagraph()
      flushQuote()
      const ordered = !bullet
      if (!list || list.ordered !== ordered) {
        flushList()
        list = { ordered, items: [] }
      }
      list.items.push((bullet ?? numbered)![1])
      continue
    }
    const quoted = /^>\s?(.*)$/.exec(line)
    if (quoted) {
      flushParagraph()
      flushList()
      quote.push(quoted[1])
      continue
    }
    if (line.trim() === '') {
      flushAll()
      continue
    }
    flushList()
    flushQuote()
    paragraph.push(line.trim())
  }
  if (code !== null) blocks.push({ type: 'code', text: code.join('\n') })
  flushAll()
  return blocks
}

/* ------------------------------------------------------------ inline -- */

export interface InlineRun {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  code?: boolean
}

type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'underline'; text: string }
  | { type: 'strike'; text: string }
  | { type: 'highlight'; text: string }
  | { type: 'color'; text: string }
  | { type: 'hl'; text: string }
  | { type: 'link'; label: string; href: string }

const MAX_INLINE_DEPTH = 6
const VALID_INLINE_TEXT_COLORS = new Set([
  'default',
  'muted',
  'accent',
  'blue',
  'green',
  'amber',
  'red',
  'purple',
])
const VALID_INLINE_HIGHLIGHTS = new Set(['none', 'yellow', 'green', 'blue', 'pink', 'purple'])

/**
 * Strict O(N) inline markdown scanner (code, bold, italic, underline, strike,
 * highlight, semantic [color:...]/[hl:...], and links).
 * Uses monotonic forward-scan cursors so adversarial unmatched markers
 * (e.g. repeated `[` or `<u>` or `[color:blue]`) never trigger quadratic backtracking.
 */
function scanInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  const len = text.length
  let plainStart = 0
  let i = 0

  let nextBacktick = -2
  let nextStar = -2
  let nextNewline = -2
  let nextOpenBracket = -2
  let nextCloseBracket = -2
  let nextCloseParen = -2
  let nextWhitespace = -2
  let nextCloseUnderline = -2
  let nextStrike = -2
  let nextHighlight = -2
  let nextColorClose = -2
  let nextHlClose = -2

  const findAfter = (cursor: number, needle: string, from: number): number => {
    if (cursor === -1) return -1
    if (cursor >= from) return cursor
    return text.indexOf(needle, from)
  }

  const findWhitespaceAfter = (from: number): number => {
    if (nextWhitespace === -1) return -1
    if (nextWhitespace >= from) return nextWhitespace
    for (let k = from; k < len; k += 1) {
      const c = text.charCodeAt(k)
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
        return k
      }
    }
    return -1
  }

  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ type: 'text', text: text.slice(plainStart, end) })
  }

  while (i < len) {
    const ch = text[i]!
    if (ch === '`') {
      nextBacktick = findAfter(nextBacktick, '`', i + 1)
      if (nextBacktick > i + 1) {
        flushPlain(i)
        tokens.push({ type: 'code', text: text.slice(i + 1, nextBacktick) })
        i = nextBacktick + 1
        plainStart = i
        continue
      }
    } else if (ch === '*') {
      if (i + 1 < len && text[i + 1] === '*') {
        nextStar = findAfter(nextStar, '*', i + 2)
        if (nextStar > i + 2 && nextStar + 1 < len && text[nextStar + 1] === '*') {
          flushPlain(i)
          tokens.push({ type: 'bold', text: text.slice(i + 2, nextStar) })
          i = nextStar + 2
          plainStart = i
          continue
        }
      } else {
        nextStar = findAfter(nextStar, '*', i + 1)
        if (nextStar > i + 1) {
          nextNewline = findAfter(nextNewline, '\n', i + 1)
          if (nextNewline === -1 || nextNewline > nextStar) {
            flushPlain(i)
            tokens.push({ type: 'italic', text: text.slice(i + 1, nextStar) })
            i = nextStar + 1
            plainStart = i
            continue
          }
        }
      }
    } else if (ch === '<' && text.startsWith('<u>', i)) {
      nextCloseUnderline = findAfter(nextCloseUnderline, '</u>', i + 3)
      if (nextCloseUnderline > i + 3) {
        flushPlain(i)
        tokens.push({ type: 'underline', text: text.slice(i + 3, nextCloseUnderline) })
        i = nextCloseUnderline + 4
        plainStart = i
        continue
      }
    } else if (ch === '~' && i + 1 < len && text[i + 1] === '~') {
      nextStrike = findAfter(nextStrike, '~~', i + 2)
      if (nextStrike > i + 2) {
        flushPlain(i)
        tokens.push({ type: 'strike', text: text.slice(i + 2, nextStrike) })
        i = nextStrike + 2
        plainStart = i
        continue
      }
    } else if (ch === '=' && i + 1 < len && text[i + 1] === '=') {
      nextHighlight = findAfter(nextHighlight, '==', i + 2)
      if (nextHighlight > i + 2) {
        flushPlain(i)
        tokens.push({ type: 'highlight', text: text.slice(i + 2, nextHighlight) })
        i = nextHighlight + 2
        plainStart = i
        continue
      }
    } else if (ch === '[') {
      if (text.startsWith('[color:', i)) {
        const closeTagBracket = text.indexOf(']', i + 7)
        if (closeTagBracket > i + 7 && closeTagBracket - (i + 7) <= 16) {
          const colorToken = text.slice(i + 7, closeTagBracket)
          if (VALID_INLINE_TEXT_COLORS.has(colorToken)) {
            nextColorClose = findAfter(nextColorClose, '[/color]', closeTagBracket + 1)
            if (nextColorClose > closeTagBracket + 1) {
              flushPlain(i)
              tokens.push({ type: 'color', text: text.slice(closeTagBracket + 1, nextColorClose) })
              i = nextColorClose + '[/color]'.length
              plainStart = i
              continue
            }
          }
        }
      } else if (text.startsWith('[hl:', i)) {
        const closeTagBracket = text.indexOf(']', i + 4)
        if (closeTagBracket > i + 4 && closeTagBracket - (i + 4) <= 16) {
          const hlToken = text.slice(i + 4, closeTagBracket)
          if (VALID_INLINE_HIGHLIGHTS.has(hlToken)) {
            nextHlClose = findAfter(nextHlClose, '[/hl]', closeTagBracket + 1)
            if (nextHlClose > closeTagBracket + 1) {
              flushPlain(i)
              tokens.push({ type: 'hl', text: text.slice(closeTagBracket + 1, nextHlClose) })
              i = nextHlClose + '[/hl]'.length
              plainStart = i
              continue
            }
          }
        }
      }
      nextCloseBracket = findAfter(nextCloseBracket, ']', i + 1)
      if (nextCloseBracket !== -1 && nextCloseBracket + 1 < len && text[nextCloseBracket + 1] === '(') {
        nextOpenBracket = findAfter(nextOpenBracket, '[', i + 1)
        const hasNestedOpen = nextOpenBracket !== -1 && nextOpenBracket < nextCloseBracket
        if (!hasNestedOpen) {
          nextCloseParen = findAfter(nextCloseParen, ')', nextCloseBracket + 2)
          if (nextCloseParen > nextCloseBracket + 2) {
            nextWhitespace = findWhitespaceAfter(nextCloseBracket + 2)
            if (nextWhitespace === -1 || nextWhitespace > nextCloseParen) {
              flushPlain(i)
              tokens.push({
                type: 'link',
                label: text.slice(i + 1, nextCloseBracket),
                href: text.slice(nextCloseBracket + 2, nextCloseParen),
              })
              i = nextCloseParen + 1
              plainStart = i
              continue
            }
          }
        }
      }
    }
    i += 1
  }
  flushPlain(len)
  return tokens
}

/** Parse inline markdown into styled runs (bounded recursion for nested styles). */
export function parseInline(text: string, depth = 0): InlineRun[] {
  if (depth >= MAX_INLINE_DEPTH) return text.length > 0 ? [{ text }] : []
  const runs: InlineRun[] = []
  for (const token of scanInlineTokens(text)) {
    if (token.type === 'text') {
      runs.push({ text: token.text })
    } else if (token.type === 'code') {
      runs.push({ text: token.text, code: true })
    } else if (token.type === 'bold') {
      runs.push(...parseInline(token.text, depth + 1).map((run) => ({ ...run, bold: true })))
    } else if (token.type === 'italic') {
      runs.push(...parseInline(token.text, depth + 1).map((run) => ({ ...run, italic: true })))
    } else if (token.type === 'underline') {
      runs.push(...parseInline(token.text, depth + 1).map((run) => ({ ...run, underline: true })))
    } else if (token.type === 'strike') {
      runs.push(...parseInline(token.text, depth + 1).map((run) => ({ ...run, strike: true })))
    } else if (token.type === 'highlight' || token.type === 'color' || token.type === 'hl') {
      runs.push(...parseInline(token.text, depth + 1))
    } else {
      runs.push({ text: token.label })
    }
  }
  return runs
}

/** Flatten inline markdown to plain text; links keep their URL in parentheses. */
export function inlineToPlainText(text: string, depth = 0): string {
  if (depth >= MAX_INLINE_DEPTH) return text
  const parts: string[] = []
  for (const token of scanInlineTokens(text)) {
    if (token.type === 'text' || token.type === 'code') {
      parts.push(token.text)
    } else if (
      token.type === 'bold' ||
      token.type === 'italic' ||
      token.type === 'underline' ||
      token.type === 'strike' ||
      token.type === 'highlight' ||
      token.type === 'color' ||
      token.type === 'hl'
    ) {
      parts.push(inlineToPlainText(token.text, depth + 1))
    } else {
      const label = inlineToPlainText(token.label, depth + 1)
      parts.push(label === token.href ? label : `${label} (${token.href})`)
    }
  }
  return parts.join('')
}

export const MAX_EXPORT_SLIDES = 500
export const MAX_EXPORT_RENDER_UNITS = 5_000

/** One export's allowance of rendered blocks/list items/code lines.
 * Table budgets alone left the obvious holes: 1 MB of slide separators
 * was 166k PDF pages and gigabytes of RSS, and "# a" repeated is 250k
 * headings. Cutting in document order with a reader-facing note keeps
 * a real document intact and makes hostile work a known quantity. */
export class ExportRenderBudget {
  private units = MAX_EXPORT_RENDER_UNITS
  truncated = false
  take(blocks: MdBlock[]): MdBlock[] {
    const out: MdBlock[] = []
    for (const block of blocks) {
      if (this.units <= 0) { this.truncated = true; break }
      if (block.type === 'list') {
        const items = block.items.slice(0, this.units)
        if (items.length < block.items.length) this.truncated = true
        this.units -= Math.max(1, items.length); out.push({ ...block, items }); continue
      }
      if (block.type === 'code') {
        const lines = block.text.split('\n')
        const kept = lines.slice(0, this.units)
        if (kept.length < lines.length) this.truncated = true
        this.units -= Math.max(1, kept.length); out.push({ ...block, text: kept.join('\n') }); continue
      }
      this.units -= 1; out.push(block)
    }
    return out
  }
  note(): string | null {
    return this.truncated
      ? `This export was truncated at its rendering limit (${MAX_EXPORT_RENDER_UNITS} blocks, list items and code lines). The full content is in the artifact itself.`
      : null
  }
}

// Rendering is CPU- and buffer-heavy; a per-user rate limit doesn't stop
// many users (or queued retries) holding many decks in memory at once.
let exportInFlight = 0
const exportWaiters: Array<() => void> = []
async function withExportSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (exportInFlight >= 2) await new Promise<void>((r) => exportWaiters.push(r))
  else exportInFlight += 1
  try { return await fn() } finally {
    const next = exportWaiters.shift()
    if (next) next(); else exportInFlight -= 1
  }
}

/* --------------------------------------------------------------- PDF -- */

interface PdfStyle {
  headingSizes: number[]
  bodySize: number
  codeSize: number
}

const DOCUMENT_STYLE: PdfStyle = { headingSizes: [22, 17, 14, 12, 11, 11], bodySize: 11, codeSize: 9.5 }
const SLIDE_STYLE: PdfStyle = { headingSizes: [28, 22, 18, 16, 14, 14], bodySize: 14, codeSize: 11 }

/**
 * Hard-break any contiguous non-whitespace run longer than `maxTokenLen` in
 * strict linear O(N) time (UTF-16 surrogate-pair safe). PDFKit's internal
 * `LineWrapper` degrades to O(N^2) when asked to wrap a single unbroken token
 * spanning tens or hundreds of thousands of characters; bounding token length
 * eliminates the quadratic blowup while leaving normal prose untouched.
 */
export function wrapLongPdfTokens(text: string, maxTokenLen: number): string {
  const cap = Math.max(8, Math.floor(maxTokenLen))
  if (text.length <= cap) return text
  const parts: string[] = []
  let segStart = 0
  let run = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      run = 0
      continue
    }
    if (run >= cap) {
      // Never split between a UTF-16 high surrogate and its low surrogate.
      let splitAt = i
      const prev = text.charCodeAt(splitAt - 1)
      if (prev >= 0xd800 && prev <= 0xdbff && splitAt + 1 < text.length) {
        splitAt += 1
        i += 1
      }
      parts.push(text.slice(segStart, splitAt))
      segStart = splitAt
      run = 0
      if (splitAt >= text.length) break
    }
    run += 1
  }
  if (segStart === 0) return text
  parts.push(text.slice(segStart))
  return parts.join('\n')
}

function pdfTokenLimitForWidth(widthPt: number, fontSizePt: number, charWidthFactor = 0.6): number {
  return Math.max(8, Math.floor(Math.max(16, widthPt) / Math.max(4, fontSizePt * charWidthFactor)))
}

function renderBlocksToPdf(doc: PDFKit.PDFDocument, blocks: MdBlock[], style: PdfStyle, budget: ExportTableBudget): void {
  const contentWidth = Math.max(72, doc.page.width - doc.page.margins.left - doc.page.margins.right)
  const bodyTokenLimit = pdfTokenLimitForWidth(contentWidth, style.bodySize, 0.55)
  const codeTokenLimit = pdfTokenLimitForWidth(contentWidth, style.codeSize, 0.62)
  for (const block of blocks) {
    if (block.type === 'heading') {
      const size = style.headingSizes[Math.min(block.level, 6) - 1]!
      const headingTokenLimit = pdfTokenLimitForWidth(contentWidth, size, 0.62)
      doc
        .font('Helvetica-Bold')
        .fontSize(size)
        .text(wrapLongPdfTokens(inlineToPlainText(block.text), headingTokenLimit), { lineGap: 2 })
        .moveDown(0.4)
        .font('Helvetica')
        .fontSize(style.bodySize)
    } else if (block.type === 'paragraph') {
      doc
        .font('Helvetica')
        .fontSize(style.bodySize)
        .text(wrapLongPdfTokens(inlineToPlainText(block.text), bodyTokenLimit), { lineGap: 3 })
        .moveDown(0.6)
    } else if (block.type === 'list') {
      block.items.forEach((item, index) => {
        const marker = block.ordered ? `${index + 1}. ` : '•  '
        doc
          .font('Helvetica')
          .fontSize(style.bodySize)
          .text(wrapLongPdfTokens(`${marker}${inlineToPlainText(item)}`, bodyTokenLimit), { indent: 14, lineGap: 2 })
      })
      doc.moveDown(0.6)
    } else if (block.type === 'quote') {
      doc
        .font('Helvetica-Oblique')
        .fontSize(style.bodySize)
        .text(wrapLongPdfTokens(inlineToPlainText(block.text), bodyTokenLimit), { indent: 16, lineGap: 3 })
        .moveDown(0.6)
        .font('Helvetica')
    } else if (block.type === 'code') {
      doc
        .font('Courier')
        .fontSize(style.codeSize)
        .text(wrapLongPdfTokens(block.text, codeTokenLimit), { lineGap: 1 })
        .moveDown(0.6)
        .font('Helvetica')
        .fontSize(style.bodySize)
    } else if (block.type === 'table') {
      renderTableToPdf(doc, block, style, budget)
      doc.moveDown(0.6)
    } else {
      doc.moveDown(0.4)
      const y = doc.y
      doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y).strokeColor('#999999').stroke()
      doc.moveDown(0.8)
    }
  }
}

const MAX_EXPORT_TABLE_COLUMNS = 50
const MAX_EXPORT_TABLE_ROWS = 500
const MIN_PDF_TABLE_COL_WIDTH = 24

/**
 * Document-level table budgets (#62). The per-table caps above never
 * bounded the work, because the 1 MB content limit still fits hundreds
 * of sparse tables and both renderers pad every row to the table's
 * full width: a header claiming 50 columns with 500 one-cell rows
 * under it is a few kilobytes of markdown and 25,000 DOCX cells. These
 * numbers are generous for a real document — 50 tables, 2,000 rows and
 * 50,000 padded cells is well past anything a person reads — and they
 * make the worst case a known quantity instead of a function of how
 * cleverly the markdown was written. Slides share one budget across
 * the deck, since a deck is one export.
 */
export const MAX_EXPORT_TABLES = 50
export const MAX_EXPORT_TOTAL_ROWS = 2_000
export const MAX_EXPORT_TOTAL_CELLS = 50_000

export interface ExportTablePlan {
  columns: number
  totalColumns: number
  /** Body rows to render; the header always renders with the table. */
  shownRows: number
  totalRows: number
  /** Reader-facing note when anything was cut, else null. */
  note: string | null
}

/**
 * One export's remaining table allowance, handed out in document
 * order. Planning is separate from rendering so PDF and DOCX cut at
 * exactly the same places and say exactly the same thing about it —
 * DOCX used to slice silently and hand back a plausible 500-row
 * document for a 2,000-row table, which is worse than an error,
 * because nothing about the file looks wrong.
 */
export class ExportTableBudget {
  private tables = MAX_EXPORT_TABLES
  private rows = MAX_EXPORT_TOTAL_ROWS
  private cells = MAX_EXPORT_TOTAL_CELLS
  private omitted = 0
  private omissionNoted = false

  /**
   * Decide what one table may render, or null when the export has no
   * allowance left for it. A table only starts if its header fits, so
   * the cell budget can't be overshot by a wide header arriving last.
   */
  plan(block: Extract<MdBlock, { type: 'table' }>): ExportTablePlan | null {
    const totalColumns = maxTableColumns(block.header, block.rows)
    if (totalColumns === 0) return null
    const columns = Math.min(totalColumns, MAX_EXPORT_TABLE_COLUMNS)
    if (this.tables <= 0 || this.cells < columns) {
      this.omitted += 1
      return null
    }
    this.tables -= 1
    this.cells -= columns
    const shownRows = Math.max(
      0,
      Math.min(block.rows.length, MAX_EXPORT_TABLE_ROWS, this.rows, Math.floor(this.cells / columns)),
    )
    this.rows -= shownRows
    this.cells -= shownRows * columns
    const parts: string[] = []
    if (shownRows < block.rows.length) parts.push(`first ${shownRows} of ${block.rows.length} rows`)
    if (columns < totalColumns) parts.push(`first ${columns} of ${totalColumns} columns`)
    return {
      columns,
      totalColumns,
      shownRows,
      totalRows: block.rows.length,
      note: parts.length > 0 ? `Showing ${parts.join(' and ')}.` : null,
    }
  }

  /**
   * The omission note, once. Thousands of tables fit in 1 MB, so a
   * note per omitted table would be its own unbounded output; the
   * first omission says the rest aren't there and the count isn't
   * worth a second pass to learn.
   */
  takeOmissionNote(): string | null {
    if (this.omitted === 0 || this.omissionNoted) return null
    this.omissionNoted = true
    return (
      'Further tables were omitted: this export reached its table limit ' +
      `(${MAX_EXPORT_TABLES} tables, ${MAX_EXPORT_TOTAL_ROWS} rows, ${MAX_EXPORT_TOTAL_CELLS} cells). ` +
      'The full content is in the artifact itself.'
    )
  }
}

function maxTableColumns(header: readonly string[], rows: readonly (readonly string[])[]): number {
  let max = header.length
  for (let i = 0; i < rows.length; i += 1) {
    const len = rows[i]!.length
    if (len > max) max = len
  }
  return max
}

function renderTableToPdf(
  doc: PDFKit.PDFDocument,
  block: Extract<MdBlock, { type: 'table' }>,
  style: PdfStyle,
  budget: ExportTableBudget,
): void {
  const plan = budget.plan(block)
  if (!plan) {
    const note = budget.takeOmissionNote()
    if (note) {
      doc.font('Helvetica-Oblique').fontSize(Math.max(8, style.bodySize - 2)).text(note, { lineGap: 2 })
      doc.font('Helvetica').fontSize(style.bodySize)
    }
    return
  }
  const columns = plan.columns
  const shownRows = block.rows.slice(0, plan.shownRows)

  const left = doc.page.margins.left
  const width = Math.max(1, doc.page.width - doc.page.margins.left - doc.page.margins.right)
  const colWidth = width / columns

  if (colWidth < MIN_PDF_TABLE_COL_WIDTH) {
    // Wide tables would compress each column below readable width (and could
    // make `colWidth - 8` negative in pdfkit). Render as compact stacked rows
    // at full page width instead.
    const stackedTokenLimit = pdfTokenLimitForWidth(width, Math.max(8, style.bodySize - 1), 0.65)
    const headers = Array.from({ length: columns }, (_, c) =>
      inlineToPlainText(block.header[c] ?? '').trim() || `Col ${c + 1}`,
    )
    doc
      .font('Helvetica-Bold')
      .fontSize(style.bodySize - 1)
      .text(wrapLongPdfTokens(headers.join(' | '), stackedTokenLimit), { width, lineGap: 2 })
    doc.font('Helvetica').fontSize(style.bodySize - 1)
    for (const row of shownRows) {
      const pairs: string[] = []
      for (let c = 0; c < columns; c += 1) {
        const val = inlineToPlainText(row[c] ?? '').trim()
        if (val) pairs.push(`${headers[c]}: ${val}`)
      }
      doc.text(
        wrapLongPdfTokens(pairs.length > 0 ? pairs.join(' · ') : '—', stackedTokenLimit),
        { width, indent: 8, lineGap: 2 },
      )
    }
  } else {
    const cellTextWidth = Math.max(1, colWidth - 8)
    const cellTokenLimit = pdfTokenLimitForWidth(cellTextWidth, Math.max(8, style.bodySize - 1), 0.65)
    const drawRow = (cells: readonly string[], bold: boolean) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(style.bodySize - 1)
      const prepared: string[] = []
      let maxCellHeight = style.bodySize
      for (let c = 0; c < columns; c += 1) {
        const safeText = wrapLongPdfTokens(inlineToPlainText(cells[c] ?? ''), cellTokenLimit)
        prepared.push(safeText)
        const h = doc.heightOfString(safeText, { width: cellTextWidth })
        if (h > maxCellHeight) maxCellHeight = h
      }
      const height = maxCellHeight + 6
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage()
      const top = doc.y
      for (let c = 0; c < columns; c += 1) {
        const x = left + c * colWidth
        doc.rect(x, top, colWidth, height).strokeColor('#999999').stroke()
        doc.text(prepared[c] ?? '', x + 4, top + 3, { width: cellTextWidth })
      }
      doc.y = top + height
      doc.x = left
    }
    drawRow(block.header, true)
    for (const row of shownRows) drawRow(row, false)
  }

  if (plan.note) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(Math.max(8, style.bodySize - 2))
      .text(plan.note, left, doc.y + 2, { width })
      .font('Helvetica')
      .fontSize(style.bodySize)
  }
}

function renderPdfNote(doc: PDFKit.PDFDocument, note: string | null): void {
  if (note) doc.font('Helvetica-Oblique').fontSize(10).text(note, { lineGap: 2 })
}

/** Direct (unslotted) markdown -> PDF renderer used inside the PDF worker thread. */
export function markdownToPdfDirect(content: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const render = new ExportRenderBudget()
    const parsedDoc = parseDocxStyleDocument(content)
    const pdfBlocks: MdBlock[] = parsedDoc.blocks.map((block): MdBlock => {
      if (block.type === 'checklist') {
        return {
          type: 'list',
          ordered: false,
          items: block.items.map((item) => `${item.checked ? '[x]' : '[ ]'} ${item.text}`),
        }
      }
      return block
    })
    renderBlocksToPdf(doc, render.take(pdfBlocks), DOCUMENT_STYLE, new ExportTableBudget())
    renderPdfNote(doc, render.note())
    doc.end()
  })
}

/** Render markdown content as a PDF document (flowing pages), stripping Rich Doc metadata. */
export function markdownToPdf(content: string): Promise<Buffer> {
  return withExportSlot(() => markdownToPdfDirect(content))
}

/** Direct (unslotted) slides -> PDF renderer used inside the PDF worker thread. */
export function slidesToPdfDirect(content: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const all = splitSlides(content)
    const budget = new ExportTableBudget()
    const render = new ExportRenderBudget()
    if (all.length === 0) {
      doc.text('(empty deck)')
    } else {
      const richDeck = parseRichSlidesForPptx(content, MAX_EXPORT_SLIDES)
      richDeck.slides.forEach((rich, index) => {
        if (index > 0) doc.addPage()
        renderBlocksToPdf(doc, render.take(parseMarkdownBlocks(rich.body)), SLIDE_STYLE, budget)
      })
      if (all.length > richDeck.slides.length) {
        doc.addPage()
        renderPdfNote(
          doc,
          `Showing the first ${richDeck.slides.length} of ${all.length} slides. The full deck is in the artifact itself.`,
        )
      }
    }
    renderPdfNote(doc, render.note())
    doc.end()
  })
}

/** Render slides-markdown as a PDF deck: one page per slide, excluding metadata & private speaker notes. */
export function slidesToPdf(content: string): Promise<Buffer> {
  return withExportSlot(() => slidesToPdfDirect(content))
}

/* --------------------------------------------------------------- CSV -- */

const CSV_STYLE_TRAILER_PREFIX = '<!-- morehelm-sheet-style:'
const CSV_STYLE_TRAILER_SUFFIX = '-->'
const MAX_CSV_STYLE_TRAILER_BYTES = 256 * 1024
const PLAIN_SIGNED_NUMBER_RE = /^[+-]\d+(?:\.\d+)?$/

function stripCsvStyleTrailer(content: string): string {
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
  if (end < CSV_STYLE_TRAILER_PREFIX.length + CSV_STYLE_TRAILER_SUFFIX.length) {
    return content
  }
  if (content.slice(end - CSV_STYLE_TRAILER_SUFFIX.length, end) !== CSV_STYLE_TRAILER_SUFFIX) {
    return content
  }
  const searchFrom = Math.max(0, end - MAX_CSV_STYLE_TRAILER_BYTES)
  const start = content.lastIndexOf(CSV_STYLE_TRAILER_PREFIX, end - CSV_STYLE_TRAILER_SUFFIX.length)
  if (start === -1 || start < searchFrom) return content
  if (start > 0 && content[start - 1] !== '\n' && content[start - 1] !== '\r') return content
  let bodyEnd = start
  while (bodyEnd > 0 && (content[bodyEnd - 1] === '\n' || content[bodyEnd - 1] === '\r')) {
    bodyEnd -= 1
  }
  return content.slice(0, bodyEnd)
}

/**
 * Neutralize spreadsheet CSV formula injection (OWASP CSV Injection) on a
 * single cell value while keeping strictly allowlisted Excel formulas
 * (`isSafeExcelFormula`) and plain signed numbers (`-42.5`, `+10`) usable.
 */
export function sanitizeCsvCell(cell: string): string {
  if (!cell) return ''
  const first = cell[0]!
  if (first === '\t' || first === '\r' || first === '\n' || first === '@') {
    return `'${cell}`
  }
  if (first === '=') {
    return isSafeExcelFormula(cell.slice(1)) ? cell : `'${cell}`
  }
  if (first === '+' || first === '-') {
    return PLAIN_SIGNED_NUMBER_RE.test(cell) ? cell : `'${cell}`
  }
  const trimmedStart = cell.trimStart()
  if (trimmedStart !== cell && trimmedStart.length > 0) {
    const lead = trimmedStart[0]!
    if (lead === '=' || lead === '+' || lead === '-' || lead === '@') {
      return `'${cell}`
    }
  }
  return cell
}

/**
 * Export a sheet artifact as safe RFC 4180 CSV:
 * - Strips any trailing `<!-- morehelm-sheet-style: {...} -->` metadata comment.
 * - Neutralizes unsafe spreadsheet formula injection payloads (`=WEBSERVICE`,
 *   `=CMD|...`, `+cmd|...`, `-2+3+cmd|...`, `@SUM(...)`, leading `\t`/`\r`) with
 *   a leading `'`, while preserving allowlisted safe formulas (`isSafeExcelFormula`)
 *   and plain signed numeric literals.
 */
export function sheetToSafeCsv(content: string): string {
  const stripped = stripCsvStyleTrailer(content)
  const sheets = parseWorkbookSheets(stripped)
  if (sheets.length <= 1) {
    const rows = (sheets[0]?.rows ?? parseCsv(stripped)).map((row) =>
      row.map((cell) => sanitizeCsvCell(cell)),
    )
    return serializeCsv(rows)
  }
  return sheets
    .map((sheet) => {
      const safeRows = sheet.rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)))
      return `--- sheet: ${sheet.name} ---\n${serializeCsv(safeRows)}`
    })
    .join('\n')
}

/* -------------------------------------------------------------- DOCX -- */

const DOCX_HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const

/** Render markdown content as a DOCX document with clean callouts, table headers, and page numbers. */
export async function markdownToDocx(content: string, title?: string): Promise<Buffer> {
  return withExportSlot(() => markdownToDocxInner(content, title))
}
async function markdownToDocxInner(content: string, title?: string): Promise<Buffer> {
  const children: (Paragraph | Table)[] = []
  const budget = new ExportTableBudget()
  const parsedDoc = parseDocxStyleDocument(content)
  const docStyle = parsedDoc.style
  const taken = takeDocxStyledBlocks(parsedDoc.blocks, MAX_EXPORT_RENDER_UNITS)
  const defaultAlignment = docStyle.defaultAlign !== 'left' ? docxAlignment(docStyle.defaultAlign) : undefined
  const subtleCellBorder = { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' }
  const tableCellBorders = {
    top: subtleCellBorder,
    bottom: subtleCellBorder,
    left: subtleCellBorder,
    right: subtleCellBorder,
  }

  for (const block of taken.blocks) {
    const blockAlignment = docxAlignment(block.style?.align) ?? defaultAlignment
    if (block.type === 'heading') {
      const isTitle = block.style?.role === 'title'
      const headingSize = isTitle
        ? pxToDocxHalfPoints(Math.max(24, docStyle.fontSizePx + 10))
        : block.level === 1
          ? pxToDocxHalfPoints(Math.max(20, docStyle.fontSizePx + 6))
          : block.level === 2
            ? pxToDocxHalfPoints(Math.max(17, docStyle.fontSizePx + 3))
            : pxToDocxHalfPoints(Math.max(15, docStyle.fontSizePx + 1))
      children.push(
        new Paragraph({
          heading: isTitle ? HeadingLevel.TITLE : DOCX_HEADINGS[Math.min(block.level, 6) - 1],
          ...(blockAlignment ? { alignment: blockAlignment } : {}),
          spacing: { before: block.level === 1 ? 240 : 180, after: 100 },
          children: buildStyledDocxRuns(block.text, {
            docStyle,
            blockStyle: block.style,
            bold: true,
            sizeHalfPoints: headingSize,
          }),
        }),
      )
    } else if (block.type === 'paragraph') {
      children.push(
        new Paragraph({
          ...(blockAlignment ? { alignment: blockAlignment } : {}),
          spacing: { after: 120 },
          children: buildStyledDocxRuns(block.text, { docStyle, blockStyle: block.style }),
        }),
      )
    } else if (block.type === 'list') {
      block.items.forEach((item, index) => {
        children.push(
          new Paragraph({
            ...(blockAlignment ? { alignment: blockAlignment } : {}),
            spacing: { after: 60 },
            children: buildStyledDocxRuns(block.ordered ? `${index + 1}. ${item}` : item, {
              docStyle,
              blockStyle: block.style,
            }),
            bullet: block.ordered ? undefined : { level: 0 },
          }),
        )
      })
    } else if (block.type === 'checklist') {
      block.items.forEach((item) => {
        const prefix = item.checked ? '☑ ' : '☐ '
        children.push(
          new Paragraph({
            ...(blockAlignment ? { alignment: blockAlignment } : {}),
            indent: { left: 240 },
            spacing: { after: 60 },
            children: buildStyledDocxRuns(`${prefix}${item.text}`, {
              docStyle,
              blockStyle: block.style,
            }),
          }),
        )
      })
    } else if (block.type === 'quote') {
      children.push(
        new Paragraph({
          children: buildStyledDocxRuns(block.text, { docStyle, blockStyle: block.style }),
          alignment: blockAlignment ?? AlignmentType.LEFT,
          indent: { left: 320, right: 160 },
          spacing: { before: 120, after: 140 },
          border: {
            left: { style: BorderStyle.SINGLE, size: 18, color: '2563EB', space: 10 },
          },
          shading: { type: ShadingType.CLEAR, fill: 'F8FAFC', color: 'auto' },
        }),
      )
    } else if (block.type === 'code') {
      const codeLines = block.text.split('\n')
      codeLines.forEach((line, idx) => {
        children.push(
          new Paragraph({
            indent: { left: 180, right: 120 },
            spacing: {
              before: idx === 0 ? 100 : 0,
              after: idx === codeLines.length - 1 ? 120 : 20,
            },
            border: {
              left: { style: BorderStyle.SINGLE, size: 8, color: '94A3B8', space: 8 },
            },
            shading: { type: ShadingType.CLEAR, fill: 'F1F5F9', color: 'auto' },
            children: [new TextRun({ text: line, font: 'Consolas', size: 19 })],
          }),
        )
      })
    } else if (block.type === 'table') {
      const plan = budget.plan(block)
      if (!plan) {
        const note = budget.takeOmissionNote()
        if (note) children.push(new Paragraph({ children: [new TextRun({ text: note, italics: true })] }))
        continue
      }
      const columns = plan.columns
      const shownRows = block.rows.slice(0, plan.shownRows)
      const toRow = (cells: readonly string[], isHeader: boolean, rowIdx: number) =>
        new TableRow({
          children: Array.from({ length: columns }, (_, c) =>
            new TableCell({
              borders: tableCellBorders,
              margins: { top: 80, bottom: 80, left: 120, right: 120 },
              shading: isHeader
                ? { type: ShadingType.CLEAR, fill: 'EEF2F7', color: 'auto' }
                : rowIdx % 2 === 1
                  ? { type: ShadingType.CLEAR, fill: 'F8FAFC', color: 'auto' }
                  : undefined,
              children: [
                new Paragraph({
                  children: buildStyledDocxRuns(cells[c] ?? '', {
                    docStyle,
                    bold: isHeader,
                  }),
                }),
              ],
            }),
          ),
        })
      children.push(
        new Table({
          rows: [
            toRow(block.header, true, 0),
            ...shownRows.map((row, rIdx) => toRow(row, false, rIdx)),
          ],
          width: { size: 100, type: WidthType.PERCENTAGE },
        }),
      )
      // The truncation note PDF always had (#62). Without it a cut
      // table reads as a complete one, and the reader has no reason
      // to go back to the artifact for the rest.
      if (plan.note) {
        children.push(new Paragraph({ children: [new TextRun({ text: plan.note, italics: true })] }))
      }
      children.push(new Paragraph({ children: [] }))
    } else {
      children.push(
        new Paragraph({
          spacing: { before: 100, after: 100 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'CBD5E1', space: 4 } },
          children: [new TextRun('')],
        }),
      )
    }
  }
  const note = taken.truncated
    ? `This export was truncated at its rendering limit (${MAX_EXPORT_RENDER_UNITS} blocks, list items and code lines). The full content is in the artifact itself.`
    : null
  if (note) children.push(new Paragraph({ children: [new TextRun({ text: note, italics: true })] }))

  const footerLabel = title?.trim() ? `${title.trim().slice(0, 80)}  ·  Page ` : 'Page '
  const footer = new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({ text: footerLabel, size: 18, color: '64748B' }),
          new TextRun({ children: [PageNumber.CURRENT], size: 18, color: '64748B' }),
          new TextRun({ text: ' of ', size: 18, color: '64748B' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 18, color: '64748B' }),
        ],
      }),
    ],
  })

  const document = new Document({
    title: title?.trim() || undefined,
    creator: 'MoreHelm',
    sections: [{ footers: { default: footer }, children }],
  })
  return Packer.toBuffer(document)
}

/* -------------------------------------------------------------- XLSX -- */

/** Render a single- or multi-sheet artifact into a native OOXML `.xlsx` Buffer. */
export async function sheetToXlsx(content: string, title?: string): Promise<Buffer> {
  return withExportSlot(async () => buildSheetXlsxBuffer(content, title))
}

import {
  parseRichSlidesForPptx,
  resolvePptxAlign,
  resolvePptxDeckPalette,
  resolvePptxFontFace,
  resolvePptxFontScale,
  resolvePptxSlideBackground,
  resolvePptxTextColor,
  type ParsedPptxRichSlide,
  type PptxDeckMeta,
  type PptxStyledPalette,
} from './office-slides-pptx.js'

/* -------------------------------------------------------------- PPTX -- */

export type PptxThemeMode = 'dark' | 'light'

type PptxPalette = PptxStyledPalette

const PPTX_ENCODER = new TextEncoder()
const SLIDE_W = 12192000 // 13.333 in (16:9 widescreen)
const SLIDE_H = 6858000 // 7.5 in
const MARGIN_X = 685800 // 0.75 in
const CONTENT_W = SLIDE_W - MARGIN_X * 2

function escapePptxXml(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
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

function buildPptxRunsXml(text: string, fontSizePt: number, colorHex: string, defaultBold = false, fontFace = 'Calibri'): string {
  const runs = parseInline(text)
  const sz = Math.round(fontSizePt * 100)
  if (runs.length === 0) {
    return `<a:r><a:rPr lang="en-US" sz="${sz}" b="${defaultBold ? '1' : '0'}" dirty="0"><a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill><a:latin typeface="${fontFace}"/></a:rPr><a:t></a:t></a:r>`
  }
  return runs
    .map((run) => {
      const b = run.bold || defaultBold ? '1' : '0'
      const i = run.italic ? '1' : '0'
      const u = run.underline ? ' u="sng"' : ''
      const strike = run.strike ? ' strike="sngStrike"' : ''
      const face = run.code ? 'Consolas' : fontFace
      return (
        `<a:r><a:rPr lang="en-US" sz="${sz}" b="${b}" i="${i}"${u}${strike} dirty="0">` +
        `<a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>` +
        `<a:latin typeface="${face}"/></a:rPr>` +
        `<a:t>${escapePptxXml(run.text)}</a:t></a:r>`
      )
    })
    .join('')
}

function buildTextBoxXml(
  shapeId: number,
  name: string,
  x: number,
  y: number,
  cx: number,
  cy: number,
  paragraphsXml: string,
  opts: { fillHex?: string; borderHex?: string; inset?: number } = {},
): string {
  const fillXml = opts.fillHex
    ? `<a:solidFill><a:srgbClr val="${opts.fillHex}"/></a:solidFill>`
    : '<a:noFill/>'
  const borderXml = opts.borderHex
    ? `<a:ln w="12700"><a:solidFill><a:srgbClr val="${opts.borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>'
  const ins = opts.inset ?? 91440
  return (
    `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="${shapeId}" name="${escapePptxXml(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.round(cx)}" cy="${Math.round(cy)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXml}${borderXml}</p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="${ins}" tIns="${ins}" rIns="${ins}" bIns="${ins}" anchor="t"/><a:lstStyle/>` +
    `${paragraphsXml}</p:txBody></p:sp>`
  )
}

function buildTableShapeXml(
  shapeId: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  block: Extract<MdBlock, { type: 'table' }>,
  plan: ExportTablePlan,
  palette: PptxPalette,
): string {
  const cols = Math.max(1, Math.min(plan.columns, 12))
  const colW = Math.floor(cx / cols)
  const shownRows = block.rows.slice(0, Math.min(plan.shownRows, 12))
  const totalRows = 1 + shownRows.length
  const rowH = Math.max(320000, Math.floor(cy / totalRows))

  const gridCols = Array.from({ length: cols }, () => `<a:gridCol w="${colW}"/>`).join('')
  const makeRow = (cells: readonly string[], isHeader: boolean, rowIdx: number) => {
    const bgHex = isHeader
      ? palette.tableHeaderBg
      : rowIdx % 2 === 1
        ? palette.tableAltBg
        : palette.bg
    const textColor = isHeader ? palette.titleText : palette.bodyText
    const cellNodes = Array.from({ length: cols }, (_, c) => {
      const txt = inlineToPlainText(cells[c] ?? '').slice(0, 240)
      return (
        `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>` +
        `<a:r><a:rPr lang="en-US" sz="1200" b="${isHeader ? '1' : '0'}" dirty="0">` +
        `<a:solidFill><a:srgbClr val="${textColor}"/></a:solidFill><a:latin typeface="Calibri"/></a:rPr>` +
        `<a:t>${escapePptxXml(txt)}</a:t></a:r></a:p></a:txBody>` +
        `<a:tcPr marL="91440" marR="91440" marT="45720" marB="45720">` +
        `<a:lnL w="6350"><a:solidFill><a:srgbClr val="${palette.border}"/></a:solidFill></a:lnL>` +
        `<a:lnR w="6350"><a:solidFill><a:srgbClr val="${palette.border}"/></a:solidFill></a:lnR>` +
        `<a:lnT w="6350"><a:solidFill><a:srgbClr val="${palette.border}"/></a:solidFill></a:lnT>` +
        `<a:lnB w="6350"><a:solidFill><a:srgbClr val="${palette.border}"/></a:solidFill></a:lnB>` +
        `<a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill></a:tcPr></a:tc>`
      )
    }).join('')
    return `<a:tr h="${rowH}">${cellNodes}</a:tr>`
  }

  const rowsXml = [makeRow(block.header, true, 0), ...shownRows.map((r, i) => makeRow(r, false, i))].join('')
  return (
    `<p:graphicFrame>` +
    `<p:nvGraphicFramePr><p:cNvPr id="${shapeId}" name="Table ${shapeId}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.round(cx)}" cy="${Math.round(rowH * totalRows)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${rowsXml}</a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`
  )
}

function buildColumnParagraphsXml(
  blocks: MdBlock[],
  algn: 'l' | 'ctr' | 'r',
  fontFace: string,
  scale: number,
  titleColor: string,
  bodyColor: string,
): string {
  const paras: string[] = []
  for (const block of blocks) {
    if (block.type === 'heading') {
      paras.push(
        `<a:p><a:pPr algn="${algn}" spcBef="8000" spcAft="6000"/>${buildPptxRunsXml(block.text, Math.round(20 * scale), titleColor, true, fontFace)}</a:p>`,
      )
    } else if (block.type === 'paragraph') {
      paras.push(
        `<a:p><a:pPr algn="${algn}" spcAft="8000"/>${buildPptxRunsXml(block.text, Math.round(15 * scale), bodyColor, false, fontFace)}</a:p>`,
      )
    } else if (block.type === 'list') {
      for (const item of block.items) {
        const bulletXml = block.ordered
          ? '<a:buAutoNum type="arabicPeriod"/>'
          : '<a:buChar char="•"/>'
        paras.push(
          `<a:p><a:pPr algn="${algn}" marL="285750" indent="-190500" spcAft="6000">${bulletXml}</a:pPr>` +
            `${buildPptxRunsXml(item, Math.round(14 * scale), bodyColor, false, fontFace)}</a:p>`,
        )
      }
    } else if (block.type === 'quote') {
      paras.push(
        `<a:p><a:pPr algn="${algn}" spcAft="8000"/>${buildPptxRunsXml(block.text, Math.round(15 * scale), titleColor, false, fontFace)}</a:p>`,
      )
    }
  }
  return paras.join('') || `<a:p><a:pPr algn="${algn}"/></a:p>`
}

function buildSlideXml(
  slide: {
    rich: ParsedPptxRichSlide
    blocks: MdBlock[]
    leftBlocks: MdBlock[]
    rightBlocks: MdBlock[]
  },
  deckMeta: PptxDeckMeta,
  slideIndex: number,
  totalSlides: number,
  palette: PptxPalette,
  tableBudget: ExportTableBudget,
): string {
  const { meta } = slide.rich
  const fontFace = resolvePptxFontFace(meta.fontFamily ?? deckMeta.fontFamily)
  const algn = resolvePptxAlign(meta.align)
  const scale = resolvePptxFontScale(meta.fontScale)
  const slideBg = resolvePptxSlideBackground(meta.tone, palette)
  const titleColor = resolvePptxTextColor(meta.textColor, palette, meta.tone, true)
  const bodyColor = resolvePptxTextColor(meta.textColor, palette, meta.tone, false)

  const shapes: string[] = []
  let nextShapeId = 2

  // Top accent bar (6px tall across the top of the slide)
  shapes.push(
    `<p:sp><p:nvSpPr><p:cNvPr id="${nextShapeId++}" name="Accent Bar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${SLIDE_W}" cy="57150"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
      `<a:solidFill><a:srgbClr val="${palette.accent}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`,
  )

  const blocks = slide.blocks
  let cursorY = 457200 // 0.5 in
  const maxBodyY = SLIDE_H - 640000

  if (meta.layout === 'title') {
    const titleBlock = blocks[0]?.type === 'heading' ? blocks[0] : null
    const restBlocks = titleBlock ? blocks.slice(1) : blocks
    const heroY = 1850000
    if (titleBlock) {
      const titlePara = `<a:p><a:pPr algn="${algn}"/>${buildPptxRunsXml(titleBlock.text, Math.round(38 * scale), titleColor, true, fontFace)}</a:p>`
      shapes.push(
        buildTextBoxXml(nextShapeId++, 'Title Hero', MARGIN_X, heroY, CONTENT_W, 1100000, titlePara, {
          inset: 45720,
        }),
      )
    }
    if (restBlocks.length > 0) {
      const subParas = buildColumnParagraphsXml(restBlocks, algn, fontFace, scale * 1.05, titleColor, bodyColor)
      shapes.push(
        buildTextBoxXml(nextShapeId++, 'Title Subtitle', MARGIN_X, heroY + 1220000, CONTENT_W, 1600000, subParas, {
          inset: 45720,
        }),
      )
    }
  } else if (meta.layout === 'callout') {
    const cardW = Math.round(CONTENT_W * 0.82)
    const cardX = Math.round((SLIDE_W - cardW) / 2)
    const cardY = 1480000
    const cardH = 3400000
    const heading = blocks[0]?.type === 'heading' ? blocks[0] : null
    const rest = heading ? blocks.slice(1) : blocks
    const calloutParas = [
      heading
        ? `<a:p><a:pPr algn="${algn}" spcAft="16000"/>${buildPptxRunsXml(heading.text, Math.round(44 * scale), palette.accent, true, fontFace)}</a:p>`
        : '',
      rest.length > 0 ? buildColumnParagraphsXml(rest, algn, fontFace, scale * 1.08, titleColor, bodyColor) : '',
    ].join('')
    shapes.push(
      buildTextBoxXml(nextShapeId++, 'Callout Hero', cardX, cardY, cardW, cardH, calloutParas, {
        fillHex: palette.surface,
        borderHex: palette.accent,
        inset: 240000,
      }),
    )
  } else if (meta.layout === 'two-column') {
    let leftCols = slide.leftBlocks
    let rightCols = slide.rightBlocks
    if (leftCols[0]?.type === 'heading') {
      const hdr = leftCols[0]
      const titlePara = `<a:p><a:pPr algn="${algn}"/>${buildPptxRunsXml(hdr.text, Math.round(28 * scale), titleColor, true, fontFace)}</a:p>`
      shapes.push(
        buildTextBoxXml(nextShapeId++, 'Slide Title', MARGIN_X, cursorY, CONTENT_W, 822960, titlePara, {
          inset: 45720,
        }),
      )
      cursorY += 914400
      leftCols = leftCols.slice(1)
    }
    const colGap = 320000
    const colW = Math.floor((CONTENT_W - colGap) / 2)
    const colH = Math.max(1200000, maxBodyY - cursorY)
    shapes.push(
      buildTextBoxXml(
        nextShapeId++,
        'Left Column',
        MARGIN_X,
        cursorY,
        colW,
        colH,
        buildColumnParagraphsXml(leftCols, algn, fontFace, scale, titleColor, bodyColor),
        { fillHex: palette.surface, borderHex: palette.border, inset: 160000 },
      ),
    )
    shapes.push(
      buildTextBoxXml(
        nextShapeId++,
        'Right Column',
        MARGIN_X + colW + colGap,
        cursorY,
        colW,
        colH,
        buildColumnParagraphsXml(rightCols, algn, fontFace, scale, titleColor, bodyColor),
        { fillHex: palette.surface, borderHex: palette.border, inset: 160000 },
      ),
    )
  } else {
    // Promote first heading as slide header block (`content` & `blank`)
    let startIdx = 0
    if (blocks[0]?.type === 'heading') {
      const titleBlock = blocks[0]
      const titleSize = Math.round((titleBlock.level === 1 ? 32 : 26) * scale)
      const titlePara = `<a:p><a:pPr algn="${algn}"/>${buildPptxRunsXml(titleBlock.text, titleSize, titleColor, true, fontFace)}</a:p>`
      shapes.push(
        buildTextBoxXml(nextShapeId++, 'Slide Title', MARGIN_X, cursorY, CONTENT_W, 822960, titlePara, {
          inset: 45720,
        }),
      )
      cursorY += 914400
      startIdx = 1
    }

    let bodyParas: string[] = []
    const flushBodyParas = () => {
      if (bodyParas.length === 0 || cursorY >= maxBodyY) {
        bodyParas = []
        return
      }
      const estHeight = Math.min(maxBodyY - cursorY, Math.max(480000, bodyParas.length * 380000))
      shapes.push(
        buildTextBoxXml(
          nextShapeId++,
          'Slide Body',
          MARGIN_X,
          cursorY,
          CONTENT_W,
          estHeight,
          bodyParas.join(''),
          { inset: 45720 },
        ),
      )
      cursorY += estHeight + 120000
      bodyParas = []
    }

    for (let i = startIdx; i < blocks.length; i += 1) {
      if (cursorY >= maxBodyY) break
      const block = blocks[i]!
      if (block.type === 'heading') {
        const sz = Math.round((block.level <= 2 ? 22 : 18) * scale)
        bodyParas.push(
          `<a:p><a:pPr algn="${algn}" spcBef="12000" spcAft="6000"/>${buildPptxRunsXml(block.text, sz, titleColor, true, fontFace)}</a:p>`,
        )
      } else if (block.type === 'paragraph') {
        bodyParas.push(
          `<a:p><a:pPr algn="${algn}" spcAft="8000"/>${buildPptxRunsXml(block.text, Math.round(16 * scale), bodyColor, false, fontFace)}</a:p>`,
        )
      } else if (block.type === 'list') {
        for (const item of block.items) {
          const bulletXml = block.ordered
            ? '<a:buAutoNum type="arabicPeriod"/>'
            : '<a:buChar char="•"/>'
          bodyParas.push(
            `<a:p><a:pPr algn="${algn}" marL="285750" indent="-190500" spcAft="6000">${bulletXml}</a:pPr>` +
              `${buildPptxRunsXml(item, Math.round(15 * scale), bodyColor, false, fontFace)}</a:p>`,
          )
        }
      } else if (block.type === 'quote') {
        flushBodyParas()
        const qH = Math.min(maxBodyY - cursorY, 760000)
        if (qH > 200000) {
          const qPara = `<a:p><a:pPr algn="${algn}"/>${buildPptxRunsXml(block.text, Math.round(15 * scale), titleColor, false, fontFace)}</a:p>`
          shapes.push(
            buildTextBoxXml(nextShapeId++, 'Callout', MARGIN_X, cursorY, CONTENT_W, qH, qPara, {
              fillHex: palette.surface,
              borderHex: palette.accent,
              inset: 137160,
            }),
          )
          cursorY += qH + 140000
        }
      } else if (block.type === 'code') {
        flushBodyParas()
        const lines = block.text.split('\n').slice(0, 14)
        const cH = Math.min(maxBodyY - cursorY, Math.max(460000, lines.length * 240000 + 180000))
        if (cH > 200000) {
          const codeParas = lines
            .map(
              (l) =>
                `<a:p><a:r><a:rPr lang="en-US" sz="1200" dirty="0"><a:solidFill><a:srgbClr val="${bodyColor}"/></a:solidFill><a:latin typeface="Consolas"/></a:rPr><a:t>${escapePptxXml(l)}</a:t></a:r></a:p>`,
            )
            .join('')
          shapes.push(
            buildTextBoxXml(nextShapeId++, 'Code Block', MARGIN_X, cursorY, CONTENT_W, cH, codeParas, {
              fillHex: palette.surface,
              borderHex: palette.border,
              inset: 137160,
            }),
          )
          cursorY += cH + 140000
        }
      } else if (block.type === 'table') {
        flushBodyParas()
        const plan = tableBudget.plan(block)
        if (!plan) continue
        const availH = Math.max(420000, maxBodyY - cursorY)
        const tblH = Math.min(availH, (1 + Math.min(plan.shownRows, 12)) * 380000)
        shapes.push(
          buildTableShapeXml(nextShapeId++, MARGIN_X, cursorY, CONTENT_W, tblH, block, plan, palette),
        )
        cursorY += tblH + 160000
      }
    }
    flushBodyParas()
  }

  // Bottom-right slide number (`1 / N`)
  const numPara = `<a:p><a:pPr algn="r"/><a:r><a:rPr lang="en-US" sz="1100" dirty="0"><a:solidFill><a:srgbClr val="${palette.mutedText}"/></a:solidFill><a:latin typeface="${fontFace}"/></a:rPr><a:t>${slideIndex + 1} / ${totalSlides}</a:t></a:r></a:p>`
  shapes.push(
    buildTextBoxXml(
      nextShapeId++,
      'Slide Number',
      SLIDE_W - MARGIN_X - 1400000,
      SLIDE_H - 460000,
      1400000,
      320000,
      numPara,
      { inset: 0 },
    ),
  )

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld>' +
    `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${slideBg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    '<p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    `${shapes.join('')}` +
    '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
    '</p:sld>'
  )
}

function buildNotesSlideXml(notesText: string): string {
  const paras = notesText
    .split('\n')
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="en-US" sz="1200" dirty="0"/><a:t>${escapePptxXml(line)}</a:t></a:r></a:p>`,
    )
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr/>' +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>` +
    '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
    '</p:notes>'
  )
}

/** Render slides-markdown into a native standards-compliant OOXML `.pptx` Buffer. */
export async function slidesToPptx(
  content: string,
  title?: string,
  opts: { theme?: PptxThemeMode } = {},
): Promise<Buffer> {
  return withExportSlot(async () => slidesToPptxInner(content, title, opts.theme === 'light' ? 'light' : 'dark'))
}

function slidesToPptxInner(content: string, title: string | undefined, theme: PptxThemeMode): Buffer {
  const richDeck = parseRichSlidesForPptx(content, MAX_EXPORT_SLIDES)
  const palette = resolvePptxDeckPalette(richDeck.deckMeta.theme, theme)
  const renderBudget = new ExportRenderBudget()
  const tableBudget = new ExportTableBudget()

  const parsedSlides = richDeck.slides.map((rich) => {
    const blocks = renderBudget.take(parseMarkdownBlocks(rich.body))
    const leftBlocks = rich.meta.layout === 'two-column' ? renderBudget.take(parseMarkdownBlocks(rich.leftBody)) : blocks
    const rightBlocks = rich.meta.layout === 'two-column' ? renderBudget.take(parseMarkdownBlocks(rich.rightBody)) : []
    return { rich, blocks, leftBlocks, rightBlocks, notes: rich.notes }
  })

  const totalSlides = parsedSlides.length
  const safeTitle = escapePptxXml((title ?? 'Presentation').trim() || 'Presentation')
  const entries: ZipArchiveEntry[] = []
  const enc = (xml: string) => PPTX_ENCODER.encode(xml)

  const slideContentOverrides: string[] = []
  const presRelItems: string[] = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
  ]
  const sldIdNodes: string[] = []

  for (let i = 0; i < totalSlides; i += 1) {
    const slideNum = i + 1
    const slide = parsedSlides[i]!
    const relId = `rId${slideNum + 1}`
    slideContentOverrides.push(
      `<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )
    presRelItems.push(
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${slideNum}.xml"/>`,
    )
    sldIdNodes.push(`<p:sldId id="${256 + i}" r:id="${relId}"/>`)

    entries.push({
      name: `ppt/slides/slide${slideNum}.xml`,
      content: enc(buildSlideXml(slide, richDeck.deckMeta, i, totalSlides, palette, tableBudget)),
    })

    const slideRels: string[] = [
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    ]
    if (slide.notes) {
      slideContentOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      )
      slideRels.push(
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${slideNum}.xml"/>`,
      )
      entries.push({
        name: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        content: enc(buildNotesSlideXml(slide.notes)),
      })
      entries.push({
        name: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        content: enc(
          '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${slideNum}.xml"/>` +
            '</Relationships>',
        ),
      })
    }
    entries.push({
      name: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      content: enc(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join('')}</Relationships>`,
      ),
    })
  }

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    `${slideContentOverrides.join('')}` +
    '</Types>'

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    '</Relationships>'

  const presentationXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    `<p:sldIdLst>${sldIdNodes.join('')}</p:sldIdLst>` +
    `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}" type="screen16x9"/>` +
    '<p:notesSz cx="6858000" cy="9144000"/>' +
    '</p:presentation>'

  const presentationRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRelItems.join('')}</Relationships>`

  const slideMasterXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '</p:spTree></p:cSld>' +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    '</p:sldMaster>'

  const slideMasterRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
    '</Relationships>'

  const slideLayoutXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">' +
    '<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
    '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>' +
    '</p:sldLayout>'

  const slideLayoutRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
    '</Relationships>'

  const themeXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="MoreHelm">' +
    '<a:themeElements>' +
    '<a:clrScheme name="MoreHelm">' +
    '<a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="1E293B"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>' +
    `<a:accent1><a:srgbClr val="${palette.accent}"/></a:accent1>` +
    '<a:accent2><a:srgbClr val="0EA5E9"/></a:accent2><a:accent3><a:srgbClr val="10B981"/></a:accent3>' +
    '<a:accent4><a:srgbClr val="F59E0B"/></a:accent4><a:accent5><a:srgbClr val="EF4444"/></a:accent5>' +
    '<a:accent6><a:srgbClr val="8B5CF6"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink>' +
    '<a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>' +
    '<a:fontScheme name="MoreHelm"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
    '<a:fmtScheme name="MoreHelm"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
    '</a:themeElements></a:theme>'

  const corePropsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    `<dc:title>${safeTitle}</dc:title>` +
    '<dc:creator>MoreHelm</dc:creator>' +
    '</cp:coreProperties>'

  const appPropsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    '<Application>MoreHelm</Application>' +
    `<Slides>${totalSlides}</Slides>` +
    '</Properties>'

  const allEntries: ZipArchiveEntry[] = [
    { name: '[Content_Types].xml', content: enc(contentTypesXml) },
    { name: '_rels/.rels', content: enc(rootRelsXml) },
    { name: 'docProps/core.xml', content: enc(corePropsXml) },
    { name: 'docProps/app.xml', content: enc(appPropsXml) },
    { name: 'ppt/presentation.xml', content: enc(presentationXml) },
    { name: 'ppt/_rels/presentation.xml.rels', content: enc(presentationRelsXml) },
    { name: 'ppt/slideMasters/slideMaster1.xml', content: enc(slideMasterXml) },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', content: enc(slideMasterRelsXml) },
    { name: 'ppt/slideLayouts/slideLayout1.xml', content: enc(slideLayoutXml) },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', content: enc(slideLayoutRelsXml) },
    { name: 'ppt/theme/theme1.xml', content: enc(themeXml) },
    ...entries,
  ]

  const bytes = buildZipArchive(allEntries, (raw) => deflateRawSync(raw))
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/* -------------------------------------------------------------- misc -- */

/** CSV export is the sheet's stored source verbatim (it IS CSV). */
export function sheetToCsv(content: string): string {
  // Re-parse + re-emit nothing: the stored form is already CSV, and
  // returning it verbatim keeps the export byte-identical to the
  // source download. The parse is a validity assertion only.
  parseCsv(content)
  return content
}
