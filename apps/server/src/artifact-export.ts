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
import PDFDocument from 'pdfkit'
import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import {
  isMarkdownFenceClose,
  matchMarkdownFence,
  parseCsv,
  splitMarkdownTableRow,
  splitSlides,
  type MarkdownFence,
} from '@overseeker/shared'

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
  code?: boolean
}

type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'link'; label: string; href: string }

const MAX_INLINE_DEPTH = 4

/**
 * Strict O(N) inline markdown scanner (code, bold, italic, links).
 * Uses monotonic forward-scan cursors so adversarial unmatched markers
 * (e.g. repeated `[` or `[a](`) never trigger quadratic backtracking.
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
    } else if (ch === '[') {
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

/** Parse inline markdown into styled runs (bounded recursion for bold/italic bodies). */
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
    } else if (token.type === 'bold' || token.type === 'italic') {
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

function renderBlocksToPdf(doc: PDFKit.PDFDocument, blocks: MdBlock[], style: PdfStyle, budget: ExportTableBudget): void {
  for (const block of blocks) {
    if (block.type === 'heading') {
      const size = style.headingSizes[Math.min(block.level, 6) - 1]!
      doc
        .font('Helvetica-Bold')
        .fontSize(size)
        .text(inlineToPlainText(block.text), { lineGap: 2 })
        .moveDown(0.4)
        .font('Helvetica')
        .fontSize(style.bodySize)
    } else if (block.type === 'paragraph') {
      doc.font('Helvetica').fontSize(style.bodySize).text(inlineToPlainText(block.text), { lineGap: 3 }).moveDown(0.6)
    } else if (block.type === 'list') {
      block.items.forEach((item, index) => {
        const marker = block.ordered ? `${index + 1}. ` : '•  '
        doc
          .font('Helvetica')
          .fontSize(style.bodySize)
          .text(`${marker}${inlineToPlainText(item)}`, { indent: 14, lineGap: 2 })
      })
      doc.moveDown(0.6)
    } else if (block.type === 'quote') {
      doc
        .font('Helvetica-Oblique')
        .fontSize(style.bodySize)
        .text(inlineToPlainText(block.text), { indent: 16, lineGap: 3 })
        .moveDown(0.6)
        .font('Helvetica')
    } else if (block.type === 'code') {
      doc.font('Courier').fontSize(style.codeSize).text(block.text, { lineGap: 1 }).moveDown(0.6).font('Helvetica').fontSize(style.bodySize)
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
    const headers = Array.from({ length: columns }, (_, c) =>
      inlineToPlainText(block.header[c] ?? '').trim() || `Col ${c + 1}`,
    )
    doc.font('Helvetica-Bold').fontSize(style.bodySize - 1).text(headers.join(' | '), { width, lineGap: 2 })
    doc.font('Helvetica').fontSize(style.bodySize - 1)
    for (const row of shownRows) {
      const pairs: string[] = []
      for (let c = 0; c < columns; c += 1) {
        const val = inlineToPlainText(row[c] ?? '').trim()
        if (val) pairs.push(`${headers[c]}: ${val}`)
      }
      doc.text(pairs.length > 0 ? pairs.join(' · ') : '—', { width, indent: 8, lineGap: 2 })
    }
  } else {
    const cellTextWidth = Math.max(1, colWidth - 8)
    const drawRow = (cells: readonly string[], bold: boolean) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(style.bodySize - 1)
      let maxCellHeight = style.bodySize
      for (let c = 0; c < columns; c += 1) {
        const h = doc.heightOfString(inlineToPlainText(cells[c] ?? ''), { width: cellTextWidth })
        if (h > maxCellHeight) maxCellHeight = h
      }
      const height = maxCellHeight + 6
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage()
      const top = doc.y
      for (let c = 0; c < columns; c += 1) {
        const x = left + c * colWidth
        doc.rect(x, top, colWidth, height).strokeColor('#999999').stroke()
        doc.text(inlineToPlainText(cells[c] ?? ''), x + 4, top + 3, { width: cellTextWidth })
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

/** Render markdown content as a PDF document (flowing pages). */
export function markdownToPdf(content: string): Promise<Buffer> {
  return withExportSlot(() => new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const render = new ExportRenderBudget()
    renderBlocksToPdf(doc, render.take(parseMarkdownBlocks(content)), DOCUMENT_STYLE, new ExportTableBudget())
    renderPdfNote(doc, render.note())
    doc.end()
  }))
}

/** Render slides-markdown as a PDF deck: one page per slide. */
export function slidesToPdf(content: string): Promise<Buffer> {
  return withExportSlot(() => new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 56 })
    const chunks: Buffer[] = []
    doc.on('data', (chunk: Buffer) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const all = splitSlides(content)
    const slides = all.slice(0, MAX_EXPORT_SLIDES)
    const budget = new ExportTableBudget()
    const render = new ExportRenderBudget()
    slides.forEach((slide, index) => {
      if (index > 0) doc.addPage()
      renderBlocksToPdf(doc, render.take(parseMarkdownBlocks(slide)), SLIDE_STYLE, budget)
    })
    if (slides.length === 0) doc.text('(empty deck)')
    if (all.length > slides.length) {
      doc.addPage()
      renderPdfNote(doc, `Showing the first ${slides.length} of ${all.length} slides. The full deck is in the artifact itself.`)
    }
    renderPdfNote(doc, render.note())
    doc.end()
  }))
}

/* -------------------------------------------------------------- DOCX -- */

function inlineToRuns(text: string): TextRun[] {
  return parseInline(text).map(
    (run) =>
      new TextRun({
        text: run.text,
        bold: run.bold,
        italics: run.italic,
        font: run.code ? 'Consolas' : undefined,
      }),
  )
}

const DOCX_HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const

/** Render markdown content as a DOCX document. */
export async function markdownToDocx(content: string): Promise<Buffer> {
  return withExportSlot(() => markdownToDocxInner(content))
}
async function markdownToDocxInner(content: string): Promise<Buffer> {
  const children: (Paragraph | Table)[] = []
  const budget = new ExportTableBudget()
  const render = new ExportRenderBudget()
  for (const block of render.take(parseMarkdownBlocks(content))) {
    if (block.type === 'heading') {
      children.push(
        new Paragraph({
          heading: DOCX_HEADINGS[Math.min(block.level, 6) - 1],
          children: inlineToRuns(block.text),
        }),
      )
    } else if (block.type === 'paragraph') {
      children.push(new Paragraph({ children: inlineToRuns(block.text) }))
    } else if (block.type === 'list') {
      block.items.forEach((item, index) => {
        children.push(
          new Paragraph({
            children: inlineToRuns(block.ordered ? `${index + 1}. ${item}` : item),
            bullet: block.ordered ? undefined : { level: 0 },
          }),
        )
      })
    } else if (block.type === 'quote') {
      children.push(
        new Paragraph({
          children: inlineToRuns(block.text),
          alignment: AlignmentType.LEFT,
          indent: { left: 360 },
        }),
      )
    } else if (block.type === 'code') {
      for (const line of block.text.split('\n')) {
        children.push(new Paragraph({ children: [new TextRun({ text: line, font: 'Consolas' })] }))
      }
    } else if (block.type === 'table') {
      const plan = budget.plan(block)
      if (!plan) {
        const note = budget.takeOmissionNote()
        if (note) children.push(new Paragraph({ children: [new TextRun({ text: note, italics: true })] }))
        continue
      }
      const columns = plan.columns
      const shownRows = block.rows.slice(0, plan.shownRows)
      const toRow = (cells: readonly string[], bold: boolean) =>
        new TableRow({
          children: Array.from({ length: columns }, (_, c) =>
            new TableCell({
              children: [
                new Paragraph({
                  children: [new TextRun({ text: inlineToPlainText(cells[c] ?? ''), bold })],
                }),
              ],
            }),
          ),
        })
      children.push(
        new Table({
          rows: [toRow(block.header, true), ...shownRows.map((row) => toRow(row, false))],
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
      children.push(new Paragraph({ children: [new TextRun('')] }))
    }
  }
  const note = render.note()
  if (note) children.push(new Paragraph({ children: [new TextRun({ text: note, italics: true })] }))
  const document = new Document({ sections: [{ children }] })
  return Packer.toBuffer(document)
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
