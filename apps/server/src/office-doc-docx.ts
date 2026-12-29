/**
 * Rich Document Editor -> WordprocessingML (`.docx`) style fidelity helper.
 *
 * Parses optional MoreHelm Rich Document metadata comments:
 *   - Leading `<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":16,"defaultAlign":"justify"} -->`
 *   - Per-block `<!-- mh-block: {"role":"title","align":"center","color":"blue","highlight":"yellow"} -->`
 * plus extended inline tokens (`<u>underline</u>`, `~~strike~~`, `==highlight==`,
 * `[hl:green]...[/hl]`, `[color:blue]...[/color]`) and checklists (`- [x]`, `- [ ]`)
 * in strictly linear O(N) time with zero external dependencies.
 */
import { AlignmentType, TextRun, UnderlineType } from 'docx'
import { isMarkdownFenceClose, matchMarkdownFence, splitMarkdownTableRow, type MarkdownFence } from '@morehelm/shared'

export type DocxFontFamily = 'sans' | 'serif' | 'editorial' | 'mono'
export type DocxAlign = 'left' | 'center' | 'right' | 'justify'
export type DocxTextColor = 'default' | 'muted' | 'accent' | 'blue' | 'green' | 'amber' | 'red' | 'purple'
export type DocxHighlightColor = 'none' | 'yellow' | 'green' | 'blue' | 'pink' | 'purple'

export interface DocxDocumentStyle {
  fontFamily: DocxFontFamily
  fontSizePx: number
  lineHeight: number
  defaultAlign: DocxAlign
}

export interface DocxBlockStyle {
  role?: 'title'
  align?: DocxAlign
  color?: Exclude<DocxTextColor, 'default'>
  highlight?: Exclude<DocxHighlightColor, 'none'>
  fontSizePx?: number
}

export type DocxStyledBlock =
  | { type: 'heading'; level: number; text: string; style?: DocxBlockStyle }
  | { type: 'paragraph'; text: string; style?: DocxBlockStyle }
  | { type: 'list'; ordered: boolean; items: string[]; style?: DocxBlockStyle }
  | { type: 'checklist'; items: Array<{ text: string; checked: boolean }>; style?: DocxBlockStyle }
  | { type: 'code'; text: string; style?: DocxBlockStyle }
  | { type: 'quote'; text: string; style?: DocxBlockStyle }
  | { type: 'table'; header: string[]; rows: string[][]; style?: DocxBlockStyle }
  | { type: 'hr'; style?: DocxBlockStyle }

export interface ParsedDocxDocument {
  style: DocxDocumentStyle
  blocks: DocxStyledBlock[]
}

const DEFAULT_DOCX_STYLE: DocxDocumentStyle = {
  fontFamily: 'sans',
  fontSizePx: 15,
  lineHeight: 1.65,
  defaultAlign: 'left',
}

const DOC_STYLE_PREFIX = '<!-- morehelm-doc-style:'
const BLOCK_STYLE_PREFIX = '<!-- mh-block:'
const MAX_INLINE_DEPTH = 6

const VALID_FONTS = new Set<string>(['sans', 'serif', 'editorial', 'mono'])
const VALID_ALIGNS = new Set<string>(['left', 'center', 'right', 'justify'])
const VALID_TEXT_COLORS = new Set<string>(['default', 'muted', 'accent', 'blue', 'green', 'amber', 'red', 'purple'])
const VALID_HIGHLIGHTS = new Set<string>(['none', 'yellow', 'green', 'blue', 'pink', 'purple'])

const WORD_FONT_MAP: Record<DocxFontFamily, string> = {
  sans: 'Calibri',
  serif: 'Georgia',
  editorial: 'Palatino Linotype',
  mono: 'Consolas',
}

const WORD_TEXT_COLOR_HEX: Record<Exclude<DocxTextColor, 'default'>, string> = {
  muted: '64748B',
  accent: '5B21B6',
  blue: '1D4ED8',
  green: '15803D',
  amber: 'B45309',
  red: 'B91C1C',
  purple: '6D28D9',
}

type WordHighlightVal = 'yellow' | 'green' | 'cyan' | 'magenta' | 'lightGray'

const WORD_HIGHLIGHT_MAP: Record<Exclude<DocxHighlightColor, 'none'>, WordHighlightVal> = {
  yellow: 'yellow',
  green: 'green',
  blue: 'cyan',
  pink: 'magenta',
  purple: 'lightGray',
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function clampFloat(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function parseJsonComment(line: string, prefix: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith('-->')) return null
  const inner = trimmed.slice(prefix.length, trimmed.length - 3).trim()
  if (!inner.startsWith('{') || !inner.endsWith('}') || inner.length > 2_000) return null
  try {
    const parsed: unknown = JSON.parse(inner)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

function sanitizeDocxBlockStyle(raw: Record<string, unknown>): DocxBlockStyle | undefined {
  const out: DocxBlockStyle = {}
  if (raw.role === 'title') out.role = 'title'
  if (typeof raw.align === 'string' && VALID_ALIGNS.has(raw.align)) {
    out.align = raw.align as DocxAlign
  }
  if (typeof raw.color === 'string' && VALID_TEXT_COLORS.has(raw.color) && raw.color !== 'default') {
    out.color = raw.color as Exclude<DocxTextColor, 'default'>
  }
  if (typeof raw.highlight === 'string' && VALID_HIGHLIGHTS.has(raw.highlight) && raw.highlight !== 'none') {
    out.highlight = raw.highlight as Exclude<DocxHighlightColor, 'none'>
  }
  if (typeof raw.fontSizePx === 'number' && Number.isFinite(raw.fontSizePx)) {
    out.fontSizePx = clampInt(raw.fontSizePx, 11, 36, DEFAULT_DOCX_STYLE.fontSizePx)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim()
  if (!t || !t.includes('-')) return false
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i]!
    if (ch !== '|' && ch !== '-' && ch !== ':' && ch !== ' ' && ch !== '\t') return false
  }
  return true
}

function isDividerLine(line: string): boolean {
  const t = line.trim()
  if (t.length < 3) return false
  const ch = t[0]
  if (ch !== '-' && ch !== '*' && ch !== '_') return false
  for (let i = 1; i < t.length; i += 1) {
    if (t[i] !== ch) return false
  }
  return true
}

function parseChecklistLine(line: string): { checked: boolean; text: string } | null {
  const t = line.trimStart()
  if (t.startsWith('- [ ] ') || t.startsWith('* [ ] ') || t === '- [ ]' || t === '* [ ]') {
    return { checked: false, text: t.slice(5).trim() }
  }
  if (
    t.startsWith('- [x] ') ||
    t.startsWith('- [X] ') ||
    t.startsWith('* [x] ') ||
    t.startsWith('* [X] ') ||
    t === '- [x]' ||
    t === '- [X]'
  ) {
    return { checked: true, text: t.slice(5).trim() }
  }
  return null
}

function parseHeadingLine(line: string): { level: number; text: string } | null {
  let level = 0
  while (level < line.length && level < 6 && line[level] === '#') level += 1
  if (level === 0 || line[level] !== ' ') return null
  return { level, text: line.slice(level + 1).trim() }
}

function parseBulletLine(line: string): string | null {
  const t = line.trimStart()
  if ((t.startsWith('- ') || t.startsWith('* ') || t.startsWith('+ ')) && !parseChecklistLine(line)) {
    return t.slice(2).trim()
  }
  return null
}

function parseOrderedLine(line: string): string | null {
  const t = line.trimStart()
  let i = 0
  while (i < t.length && i < 6 && t[i]! >= '0' && t[i]! <= '9') i += 1
  if (i === 0) return null
  if ((t[i] === '.' || t[i] === ')') && t[i + 1] === ' ') return t.slice(i + 2).trim()
  return null
}

/** Parse Markdown + optional Rich Document style metadata into styled DOCX blocks. */
export function parseDocxStyleDocument(source: string): ParsedDocxDocument {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const blocks: DocxStyledBlock[] = []
  let style: DocxDocumentStyle = { ...DEFAULT_DOCX_STYLE }
  let i = 0

  while (i < lines.length && lines[i]!.trim() === '') i += 1
  if (i < lines.length) {
    const rawDoc = parseJsonComment(lines[i]!, DOC_STYLE_PREFIX)
    if (rawDoc) {
      style = {
        fontFamily:
          typeof rawDoc.fontFamily === 'string' && VALID_FONTS.has(rawDoc.fontFamily)
            ? (rawDoc.fontFamily as DocxFontFamily)
            : DEFAULT_DOCX_STYLE.fontFamily,
        fontSizePx: clampInt(rawDoc.fontSizePx, 11, 36, DEFAULT_DOCX_STYLE.fontSizePx),
        lineHeight: clampFloat(rawDoc.lineHeight, 1.2, 2.4, DEFAULT_DOCX_STYLE.lineHeight),
        defaultAlign:
          typeof rawDoc.defaultAlign === 'string' && VALID_ALIGNS.has(rawDoc.defaultAlign)
            ? (rawDoc.defaultAlign as DocxAlign)
            : DEFAULT_DOCX_STYLE.defaultAlign,
      }
      i += 1
    }
  }

  let pendingStyle: DocxBlockStyle | undefined
  let paragraph: string[] = []
  let paragraphStyle: DocxBlockStyle | undefined
  let list: { ordered: boolean; items: string[]; style?: DocxBlockStyle } | null = null
  let checklist: { items: Array<{ text: string; checked: boolean }>; style?: DocxBlockStyle } | null = null
  let quote: { lines: string[]; style?: DocxBlockStyle } | null = null
  let code: { lines: string[]; style?: DocxBlockStyle } | null = null
  let codeFence: MarkdownFence | null = null

  const consumeStyle = (): DocxBlockStyle | undefined => {
    const next = pendingStyle
    pendingStyle = undefined
    return next
  }

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({
        type: 'paragraph',
        text: paragraph.join(' '),
        ...(paragraphStyle ? { style: paragraphStyle } : {}),
      })
      paragraph = []
      paragraphStyle = undefined
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push({
        type: 'list',
        ordered: list.ordered,
        items: list.items,
        ...(list.style ? { style: list.style } : {}),
      })
      list = null
    }
  }
  const flushChecklist = () => {
    if (checklist) {
      blocks.push({
        type: 'checklist',
        items: checklist.items,
        ...(checklist.style ? { style: checklist.style } : {}),
      })
      checklist = null
    }
  }
  const flushQuote = () => {
    if (quote) {
      blocks.push({
        type: 'quote',
        text: quote.lines.join(' '),
        ...(quote.style ? { style: quote.style } : {}),
      })
      quote = null
    }
  }
  const flushAll = () => {
    flushParagraph()
    flushList()
    flushChecklist()
    flushQuote()
  }

  for (; i < lines.length; i += 1) {
    const line = lines[i]!
    if (code !== null) {
      if (codeFence && isMarkdownFenceClose(line, codeFence.char, codeFence.length)) {
        blocks.push({
          type: 'code',
          text: code.lines.join('\n'),
          ...(code.style ? { style: code.style } : {}),
        })
        code = null
        codeFence = null
      } else {
        code.lines.push(line)
      }
      continue
    }

    const blockMeta = parseJsonComment(line, BLOCK_STYLE_PREFIX)
    if (blockMeta) {
      flushAll()
      pendingStyle = sanitizeDocxBlockStyle(blockMeta)
      continue
    }

    const fence = matchMarkdownFence(line)
    if (fence) {
      flushAll()
      code = { lines: [], style: consumeStyle() }
      codeFence = fence
      continue
    }

    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      flushAll()
      const header = splitMarkdownTableRow(line)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        rows.push(splitMarkdownTableRow(lines[i]!))
        i += 1
      }
      i -= 1
      const tblStyle = consumeStyle()
      blocks.push({ type: 'table', header, rows, ...(tblStyle ? { style: tblStyle } : {}) })
      continue
    }

    const heading = parseHeadingLine(line)
    if (heading) {
      flushAll()
      const hStyle = consumeStyle()
      blocks.push({
        type: 'heading',
        level: heading.level,
        text: heading.text,
        ...(hStyle ? { style: hStyle } : {}),
      })
      continue
    }

    if (isDividerLine(line)) {
      flushAll()
      const hrStyle = consumeStyle()
      blocks.push({ type: 'hr', ...(hrStyle ? { style: hrStyle } : {}) })
      continue
    }

    const checkItem = parseChecklistLine(line)
    if (checkItem) {
      flushParagraph()
      flushList()
      flushQuote()
      if (!checklist) checklist = { items: [], style: consumeStyle() }
      checklist.items.push(checkItem)
      continue
    }

    const bullet = parseBulletLine(line)
    const ordered = bullet === null ? parseOrderedLine(line) : null
    if (bullet !== null || ordered !== null) {
      flushParagraph()
      flushChecklist()
      flushQuote()
      const isOrdered = bullet === null
      if (!list || list.ordered !== isOrdered) {
        flushList()
        list = { ordered: isOrdered, items: [], style: consumeStyle() }
      }
      list.items.push(isOrdered ? ordered! : bullet!)
      continue
    }

    if (line.trim().startsWith('>')) {
      flushParagraph()
      flushList()
      flushChecklist()
      if (!quote) quote = { lines: [], style: consumeStyle() }
      const trimmed = line.trim()
      quote.lines.push(trimmed.startsWith('> ') ? trimmed.slice(2) : trimmed.slice(1).trimStart())
      continue
    }

    if (line.trim().length === 0) {
      flushAll()
      continue
    }

    flushList()
    flushChecklist()
    flushQuote()
    if (paragraph.length === 0) paragraphStyle = consumeStyle()
    paragraph.push(line.trim())
  }

  if (code !== null) {
    blocks.push({
      type: 'code',
      text: code.lines.join('\n'),
      ...(code.style ? { style: code.style } : {}),
    })
  }
  flushAll()

  return { style, blocks }
}

/** Map alignment token to docx AlignmentType (`w:jc`). */
export function docxAlignment(align: DocxAlign | undefined): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
  switch (align) {
    case 'left':
      return AlignmentType.LEFT
    case 'center':
      return AlignmentType.CENTER
    case 'right':
      return AlignmentType.RIGHT
    case 'justify':
      return AlignmentType.JUSTIFIED
    default:
      return undefined
  }
}

/** Convert pixel font size (11..36px) to OOXML half-points (`w:sz`, 16px = 12pt = 24 half-points). */
export function pxToDocxHalfPoints(px: number): number {
  return Math.max(16, Math.min(72, Math.round(px * 1.5)))
}

/** Map font family token to Word font name (`w:rFonts`). */
export function docxFontName(family: DocxFontFamily): string {
  return WORD_FONT_MAP[family] ?? 'Calibri'
}

interface InlineRunSpec {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  code?: boolean
  color?: Exclude<DocxTextColor, 'default'>
  highlight?: Exclude<DocxHighlightColor, 'none'>
}

function parseDocxInlineSegment(
  text: string,
  inherit: Omit<InlineRunSpec, 'text'>,
  depth: number,
  out: InlineRunSpec[],
): void {
  if (!text) return
  if (depth >= MAX_INLINE_DEPTH) {
    out.push({ text, ...inherit })
    return
  }

  const lastCode = text.lastIndexOf('`')
  const lastBold = text.lastIndexOf('**')
  const lastItalic = text.lastIndexOf('*')
  const lastUnderline = text.lastIndexOf('</u>')
  const lastStrike = text.lastIndexOf('~~')
  const lastHighlight = text.lastIndexOf('==')
  const lastHlEnd = text.lastIndexOf('[/hl]')
  const lastColorEnd = text.lastIndexOf('[/color]')
  const lastLinkMid = text.lastIndexOf('](')

  let i = 0
  let plainStart = 0
  const flushPlain = (end: number) => {
    if (end > plainStart) out.push({ text: text.slice(plainStart, end), ...inherit })
  }

  while (i < text.length) {
    const ch = text[i]!
    if (ch === '`' && lastCode > i) {
      const close = text.indexOf('`', i + 1)
      if (close > i + 1) {
        flushPlain(i)
        out.push({ text: text.slice(i + 1, close), ...inherit, code: true })
        i = close + 1
        plainStart = i
        continue
      }
    }
    if (ch === '*' && text[i + 1] === '*' && lastBold > i + 1) {
      const close = text.indexOf('**', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseDocxInlineSegment(text.slice(i + 2, close), { ...inherit, bold: true }, depth + 1, out)
        i = close + 2
        plainStart = i
        continue
      }
    }
    if (ch === '*' && text[i + 1] !== '*' && lastItalic > i) {
      const close = text.indexOf('*', i + 1)
      if (close > i + 1) {
        flushPlain(i)
        parseDocxInlineSegment(text.slice(i + 1, close), { ...inherit, italic: true }, depth + 1, out)
        i = close + 1
        plainStart = i
        continue
      }
    }
    if (ch === '<' && text.startsWith('<u>', i) && lastUnderline > i + 2) {
      const close = text.indexOf('</u>', i + 3)
      if (close > i + 3) {
        flushPlain(i)
        parseDocxInlineSegment(text.slice(i + 3, close), { ...inherit, underline: true }, depth + 1, out)
        i = close + 4
        plainStart = i
        continue
      }
    }
    if (ch === '~' && text[i + 1] === '~' && lastStrike > i + 1) {
      const close = text.indexOf('~~', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseDocxInlineSegment(text.slice(i + 2, close), { ...inherit, strike: true }, depth + 1, out)
        i = close + 2
        plainStart = i
        continue
      }
    }
    if (ch === '=' && text[i + 1] === '=' && lastHighlight > i + 1) {
      const close = text.indexOf('==', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseDocxInlineSegment(text.slice(i + 2, close), { ...inherit, highlight: 'yellow' }, depth + 1, out)
        i = close + 2
        plainStart = i
        continue
      }
    }
    if (ch === '[' && text.startsWith('[color:', i) && lastColorEnd > i + 7) {
      const closeBracket = text.indexOf(']', i + 7)
      if (closeBracket > i + 7 && closeBracket - (i + 7) <= 16) {
        const token = text.slice(i + 7, closeBracket)
        if (VALID_TEXT_COLORS.has(token) && token !== 'default') {
          const closeTag = text.indexOf('[/color]', closeBracket + 1)
          if (closeTag > closeBracket + 1) {
            flushPlain(i)
            parseDocxInlineSegment(
              text.slice(closeBracket + 1, closeTag),
              { ...inherit, color: token as Exclude<DocxTextColor, 'default'> },
              depth + 1,
              out,
            )
            i = closeTag + '[/color]'.length
            plainStart = i
            continue
          }
        }
      }
    }
    if (ch === '[' && text.startsWith('[hl:', i) && lastHlEnd > i + 4) {
      const closeBracket = text.indexOf(']', i + 4)
      if (closeBracket > i + 4 && closeBracket - (i + 4) <= 16) {
        const token = text.slice(i + 4, closeBracket)
        if (VALID_HIGHLIGHTS.has(token) && token !== 'none') {
          const closeTag = text.indexOf('[/hl]', closeBracket + 1)
          if (closeTag > closeBracket + 1) {
            flushPlain(i)
            parseDocxInlineSegment(
              text.slice(closeBracket + 1, closeTag),
              { ...inherit, highlight: token as Exclude<DocxHighlightColor, 'none'> },
              depth + 1,
              out,
            )
            i = closeTag + '[/hl]'.length
            plainStart = i
            continue
          }
        }
      }
    }
    if (ch === '[' && lastLinkMid > i) {
      const mid = text.indexOf('](', i + 1)
      if (mid > i + 1) {
        const closeParen = text.indexOf(')', mid + 2)
        if (closeParen > mid + 2) {
          const label = text.slice(i + 1, mid)
          if (!label.includes('\n')) {
            flushPlain(i)
            parseDocxInlineSegment(label, { ...inherit, underline: true, color: inherit.color ?? 'blue' }, depth + 1, out)
            i = closeParen + 1
            plainStart = i
            continue
          }
        }
      }
    }
    i += 1
  }
  flushPlain(text.length)
}

/** Convert rich inline text into styled `docx` `TextRun[]` honoring document & block style. */
export function buildStyledDocxRuns(
  text: string,
  options: {
    docStyle: DocxDocumentStyle
    blockStyle?: DocxBlockStyle
    bold?: boolean
    sizeHalfPoints?: number
  },
): TextRun[] {
  const runs: InlineRunSpec[] = []
  parseDocxInlineSegment(
    text,
    {
      ...(options.bold ? { bold: true } : {}),
      ...(options.blockStyle?.color ? { color: options.blockStyle.color } : {}),
      ...(options.blockStyle?.highlight ? { highlight: options.blockStyle.highlight } : {}),
    },
    0,
    runs,
  )

  const defaultFont = docxFontName(options.docStyle.fontFamily)
  const effectiveSize =
    options.sizeHalfPoints ??
    pxToDocxHalfPoints(options.blockStyle?.fontSizePx ?? options.docStyle.fontSizePx)

  return runs.map((run) => {
    const colorHex = run.color ? WORD_TEXT_COLOR_HEX[run.color] : undefined
    const highlightVal = run.highlight ? WORD_HIGHLIGHT_MAP[run.highlight] : undefined
    return new TextRun({
      text: run.text,
      bold: run.bold,
      italics: run.italic,
      underline: run.underline ? { type: UnderlineType.SINGLE } : undefined,
      strike: run.strike,
      font: run.code ? 'Consolas' : defaultFont,
      size: effectiveSize,
      ...(colorHex ? { color: colorHex } : {}),
      ...(highlightVal ? { highlight: highlightVal } : {}),
    })
  })
}

/** Apply the same render-unit budget as ExportRenderBudget across DocxStyledBlock items. */
export function takeDocxStyledBlocks(
  blocks: readonly DocxStyledBlock[],
  maxUnits: number,
): { blocks: DocxStyledBlock[]; truncated: boolean } {
  let units = maxUnits
  let truncated = false
  const out: DocxStyledBlock[] = []
  for (const block of blocks) {
    if (units <= 0) {
      truncated = true
      break
    }
    if (block.type === 'list') {
      const items = block.items.slice(0, units)
      if (items.length < block.items.length) truncated = true
      units -= Math.max(1, items.length)
      out.push({ ...block, items })
      continue
    }
    if (block.type === 'checklist') {
      const items = block.items.slice(0, units)
      if (items.length < block.items.length) truncated = true
      units -= Math.max(1, items.length)
      out.push({ ...block, items })
      continue
    }
    if (block.type === 'code') {
      const lines = block.text.split('\n')
      const kept = lines.slice(0, units)
      if (kept.length < lines.length) truncated = true
      units -= Math.max(1, kept.length)
      out.push({ ...block, text: kept.join('\n') })
      continue
    }
    units -= 1
    out.push(block)
  }
  return { blocks: out, truncated }
}
