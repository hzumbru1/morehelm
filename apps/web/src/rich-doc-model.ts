/**
 * Backwards-compatible Rich Document model, parser, serializer, and inline
 * formatting helpers for MoreHelm's Document Editor.
 *
 * Storage format:
 *   - Plain Markdown opens cleanly with zero modification.
 *   - Optional leading document style comment:
 *       `<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":16} -->`
 *   - Optional per-block style comment immediately preceding a block:
 *       `<!-- mh-block: {"align":"center","color":"blue"} -->`
 *   - Safe inline tokens (parsed in strictly linear O(N) time into pure data
 *     runs for React — never HTML-injected):
 *       `**bold**`, `*italic*`, `<u>underline</u>`, `~~strike~~`, `` `code` ``,
 *       `==highlight==`, `[hl:green]...[/hl]`, `[color:blue]...[/color]`,
 *       `[label](https://...)`
 */

export type DocFontFamily = 'sans' | 'serif' | 'editorial' | 'mono'
export type DocAlign = 'left' | 'center' | 'right' | 'justify'
export type DocPageMode = 'page' | 'full'
export type DocTextColor =
  | 'default'
  | 'muted'
  | 'accent'
  | 'blue'
  | 'green'
  | 'amber'
  | 'red'
  | 'purple'
export type DocHighlightColor = 'none' | 'yellow' | 'green' | 'blue' | 'pink' | 'purple'

export const DOC_FONT_FAMILIES: readonly { id: DocFontFamily; label: string }[] = [
  { id: 'sans', label: 'Sans' },
  { id: 'serif', label: 'Serif' },
  { id: 'editorial', label: 'Editorial' },
  { id: 'mono', label: 'Mono' },
]

export const DOC_FONT_SIZES: readonly number[] = [11, 12, 14, 15, 16, 18, 20, 24, 30, 36]

export const DOC_TEXT_COLORS: readonly { id: DocTextColor; label: string }[] = [
  { id: 'default', label: 'Default' },
  { id: 'muted', label: 'Muted' },
  { id: 'accent', label: 'Accent' },
  { id: 'blue', label: 'Blue' },
  { id: 'green', label: 'Green' },
  { id: 'amber', label: 'Amber' },
  { id: 'red', label: 'Red' },
  { id: 'purple', label: 'Purple' },
]

export const DOC_HIGHLIGHT_COLORS: readonly { id: DocHighlightColor; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'yellow', label: 'Yellow' },
  { id: 'green', label: 'Green' },
  { id: 'blue', label: 'Blue' },
  { id: 'pink', label: 'Pink' },
  { id: 'purple', label: 'Purple' },
]

export interface DocStyleSettings {
  fontFamily: DocFontFamily
  fontSizePx: number
  lineHeight: number
  pageMode: DocPageMode
  defaultAlign: DocAlign
}

export const DEFAULT_DOC_STYLE: DocStyleSettings = {
  fontFamily: 'sans',
  fontSizePx: 15,
  lineHeight: 1.65,
  pageMode: 'page',
  defaultAlign: 'left',
}

export interface DocBlockStyle {
  align?: DocAlign
  color?: DocTextColor
  highlight?: DocHighlightColor
  fontSizePx?: number
}

export type RichDocBlockKind =
  | 'title'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'paragraph'
  | 'quote'
  | 'code'
  | 'bullet_list'
  | 'ordered_list'
  | 'checklist'
  | 'table'
  | 'divider'

export type DocTableColumnAlign = 'none' | 'left' | 'center' | 'right'
export type RichDocListItemKind = 'bullet' | 'ordered' | 'checklist'

export interface RichDocChecklistItem {
  text: string
  checked: boolean
  /** Optional leading-space indentation for nested checklist items (omitted when 0). */
  indent?: number
  /** Optional nested non-checklist child kind (omitted for standard checklist rows). */
  itemKind?: 'bullet' | 'ordered'
  /** Optional explicit ordered number when `itemKind === 'ordered'`. */
  itemNumber?: number
}

interface RichDocBlockBase {
  id: string
  style?: DocBlockStyle
  /** 1-based inclusive line span in the serialized Markdown source. */
  startLine: number
  endLine: number
}

export type RichDocBlock =
  | (RichDocBlockBase & {
      kind:
        | 'title'
        | 'heading1'
        | 'heading2'
        | 'heading3'
        | 'heading4'
        | 'heading5'
        | 'heading6'
        | 'paragraph'
        | 'quote'
      text: string
    })
  | (RichDocBlockBase & {
      kind: 'code'
      language: string
      text: string
    })
  | (RichDocBlockBase & {
      kind: 'bullet_list'
      items: string[]
      itemIndents?: number[]
      itemKinds?: RichDocListItemKind[]
      itemNumbers?: (number | undefined)[]
      itemChecked?: (boolean | undefined)[]
    })
  | (RichDocBlockBase & {
      kind: 'ordered_list'
      items: string[]
      startNumber?: number
      itemIndents?: number[]
      itemKinds?: RichDocListItemKind[]
      itemNumbers?: (number | undefined)[]
      itemChecked?: (boolean | undefined)[]
    })
  | (RichDocBlockBase & {
      kind: 'checklist'
      items: RichDocChecklistItem[]
    })
  | (RichDocBlockBase & {
      kind: 'table'
      header: string[]
      rows: string[][]
      alignments?: DocTableColumnAlign[]
    })
  | (RichDocBlockBase & {
      kind: 'divider'
    })

export interface RichDocumentModel {
  style: DocStyleSettings
  blocks: RichDocBlock[]
}

export interface RichInlineRun {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  code?: boolean
  color?: Exclude<DocTextColor, 'default'>
  highlight?: Exclude<DocHighlightColor, 'none'>
  href?: string
}

const VALID_FONTS = new Set<string>(['sans', 'serif', 'editorial', 'mono'])
const VALID_ALIGNS = new Set<string>(['left', 'center', 'right', 'justify'])
const VALID_PAGE_MODES = new Set<string>(['page', 'full'])
const VALID_TEXT_COLORS = new Set<string>([
  'default',
  'muted',
  'accent',
  'blue',
  'green',
  'amber',
  'red',
  'purple',
])
const VALID_HIGHLIGHTS = new Set<string>(['none', 'yellow', 'green', 'blue', 'pink', 'purple'])

const DOC_STYLE_PREFIX = '<!-- morehelm-doc-style:'
const BLOCK_STYLE_PREFIX = '<!-- mh-block:'
const MAX_INLINE_DEPTH = 6

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

function clampFloat(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.max(min, Math.min(max, value))
  return Math.round(clamped * 100) / 100
}

function parseJsonComment(line: string, prefix: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith('-->')) return null
  const inner = trimmed.slice(prefix.length, trimmed.length - 3).trim()
  if (!inner.startsWith('{') || !inner.endsWith('}')) return null
  if (inner.length > 2_000) return null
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

function sanitizeDocStyle(raw: Record<string, unknown> | null): DocStyleSettings {
  if (!raw) return { ...DEFAULT_DOC_STYLE }
  return {
    fontFamily:
      typeof raw.fontFamily === 'string' && VALID_FONTS.has(raw.fontFamily)
        ? (raw.fontFamily as DocFontFamily)
        : DEFAULT_DOC_STYLE.fontFamily,
    fontSizePx: clampInt(raw.fontSizePx, 11, 36, DEFAULT_DOC_STYLE.fontSizePx),
    lineHeight: clampFloat(raw.lineHeight, 1.2, 2.4, DEFAULT_DOC_STYLE.lineHeight),
    pageMode:
      typeof raw.pageMode === 'string' && VALID_PAGE_MODES.has(raw.pageMode)
        ? (raw.pageMode as DocPageMode)
        : DEFAULT_DOC_STYLE.pageMode,
    defaultAlign:
      typeof raw.defaultAlign === 'string' && VALID_ALIGNS.has(raw.defaultAlign)
        ? (raw.defaultAlign as DocAlign)
        : DEFAULT_DOC_STYLE.defaultAlign,
  }
}

function sanitizeBlockMeta(raw: Record<string, unknown> | null): {
  role?: 'title'
  style?: DocBlockStyle
} {
  if (!raw) return {}
  const role = raw.role === 'title' ? 'title' : undefined
  const style: DocBlockStyle = {}
  if (typeof raw.align === 'string' && VALID_ALIGNS.has(raw.align)) {
    style.align = raw.align as DocAlign
  }
  if (typeof raw.color === 'string' && VALID_TEXT_COLORS.has(raw.color) && raw.color !== 'default') {
    style.color = raw.color as DocTextColor
  }
  if (
    typeof raw.highlight === 'string' &&
    VALID_HIGHLIGHTS.has(raw.highlight) &&
    raw.highlight !== 'none'
  ) {
    style.highlight = raw.highlight as DocHighlightColor
  }
  if (typeof raw.fontSizePx === 'number' && Number.isFinite(raw.fontSizePx)) {
    style.fontSizePx = clampInt(raw.fontSizePx, 11, 36, DEFAULT_DOC_STYLE.fontSizePx)
  }
  const hasStyle = Object.keys(style).length > 0
  return { ...(role ? { role } : {}), ...(hasStyle ? { style } : {}) }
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

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim()
  if (!t || !t.includes('-')) return false
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i]!
    if (ch !== '|' && ch !== '-' && ch !== ':' && ch !== ' ' && ch !== '\t') return false
  }
  return true
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += trimmed[i]
  }
  cells.push(current.trim())
  return cells
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replaceAll('|', '\\|').trim()
}

function parseFenceOpener(line: string): { char: '`' | '~'; length: number; language: string } | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i += 1
  const ch = line[i]
  if (ch !== '`' && ch !== '~') return null
  let len = 0
  while (i + len < line.length && line[i + len] === ch) len += 1
  if (len < 3) return null
  const info = line.slice(i + len).trim()
  if (ch === '`' && info.includes('`')) return null
  return { char: ch, length: len, language: info.slice(0, 40) }
}

function isFenceCloser(line: string, char: '`' | '~', minLen: number): boolean {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') i += 1
  let len = 0
  while (i + len < line.length && line[i + len] === char) len += 1
  if (len < minLen) return false
  return line.slice(i + len).trim().length === 0
}

function parseTableAlignments(line: string, colCount: number): DocTableColumnAlign[] | undefined {
  const cells = splitTableCells(line)
  const alignments: DocTableColumnAlign[] = Array.from({ length: colCount }, (_, idx) => {
    const raw = (cells[idx] ?? '').trim()
    const startsColon = raw.startsWith(':')
    const endsColon = raw.endsWith(':') && raw.length >= 2
    if (startsColon && endsColon) return 'center'
    if (startsColon) return 'left'
    if (endsColon) return 'right'
    return 'none'
  })
  return alignments.some((a) => a !== 'none') ? alignments : undefined
}

function countLeadingSpaces(line: string): number {
  let spaces = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === ' ') {
      spaces += 1
    } else if (ch === '\t') {
      spaces += 2
    } else {
      break
    }
  }
  return Math.min(spaces, 24)
}

function parseHeadingLine(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  let hashes = 0
  while (hashes < line.length && hashes < 6 && line[hashes] === '#') hashes += 1
  if (hashes === 0 || (line[hashes] !== ' ' && line[hashes] !== '\t')) return null
  return { level: hashes as 1 | 2 | 3 | 4 | 5 | 6, text: line.slice(hashes + 1).trim() }
}

function parseChecklistLine(line: string): { text: string; checked: boolean; indent: number } | null {
  const indent = countLeadingSpaces(line)
  const trimmed = line.trimStart()
  if (
    trimmed.startsWith('- [ ] ') ||
    trimmed.startsWith('* [ ] ') ||
    trimmed.startsWith('+ [ ] ') ||
    trimmed === '- [ ]' ||
    trimmed === '* [ ]' ||
    trimmed === '+ [ ]'
  ) {
    return { checked: false, text: trimmed.slice(5).trim(), indent }
  }
  if (
    trimmed.startsWith('- [x] ') ||
    trimmed.startsWith('- [X] ') ||
    trimmed.startsWith('* [x] ') ||
    trimmed.startsWith('* [X] ') ||
    trimmed.startsWith('+ [x] ') ||
    trimmed.startsWith('+ [X] ') ||
    trimmed === '- [x]' ||
    trimmed === '- [X]' ||
    trimmed === '* [x]' ||
    trimmed === '* [X]' ||
    trimmed === '+ [x]' ||
    trimmed === '+ [X]'
  ) {
    return { checked: true, text: trimmed.slice(5).trim(), indent }
  }
  return null
}

function parseBulletLine(line: string): { text: string; indent: number } | null {
  const indent = countLeadingSpaces(line)
  const trimmed = line.trimStart()
  if (
    (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('+ ')) &&
    !parseChecklistLine(line)
  ) {
    return { text: trimmed.slice(2).trim(), indent }
  }
  return null
}

function parseOrderedLine(line: string): { text: string; indent: number; number: number } | null {
  const indent = countLeadingSpaces(line)
  const trimmed = line.trimStart()
  let i = 0
  while (i < trimmed.length && i < 6 && trimmed[i]! >= '0' && trimmed[i]! <= '9') i += 1
  if (i === 0) return null
  if ((trimmed[i] === '.' || trimmed[i] === ')') && trimmed[i + 1] === ' ') {
    const number = Number.parseInt(trimmed.slice(0, i), 10)
    return { text: trimmed.slice(i + 2).trim(), indent, number: Number.isFinite(number) ? number : 1 }
  }
  return null
}

function headingKindForLevel(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  role?: 'title',
): 'title' | 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'heading5' | 'heading6' {
  if (role === 'title') return 'title'
  switch (level) {
    case 1:
      return 'heading1'
    case 2:
      return 'heading2'
    case 3:
      return 'heading3'
    case 4:
      return 'heading4'
    case 5:
      return 'heading5'
    case 6:
      return 'heading6'
  }
}

/**
 * Compute per-item display / serialization numbers for ordered items inside a
 * `bullet_list` or `ordered_list` block, respecting custom `startNumber`,
 * nested `itemIndents`, mixed `itemKinds`, and explicit per-level start
 * numbers in `itemNumbers`.
 */
export function computeOrderedListItemNumbers(block: {
  kind: 'bullet_list' | 'ordered_list'
  items: string[]
  startNumber?: number
  itemIndents?: number[]
  itemKinds?: RichDocListItemKind[]
  itemNumbers?: (number | undefined)[]
}): (number | undefined)[] {
  const counters = new Map<number, number>()
  const baseIndent = block.itemIndents?.[0] ?? 0
  const result: (number | undefined)[] = []

  for (let i = 0; i < block.items.length; i += 1) {
    const indent = block.itemIndents?.[i] ?? 0
    const itemKind: RichDocListItemKind =
      block.itemKinds?.[i] ?? (block.kind === 'ordered_list' ? 'ordered' : 'bullet')

    for (const key of Array.from(counters.keys())) {
      if (key > indent) counters.delete(key)
    }

    if (itemKind !== 'ordered') {
      result.push(undefined)
      continue
    }

    const prev = counters.get(indent)
    let num: number
    if (prev === undefined) {
      const explicit = block.itemNumbers?.[i]
      if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
        num = Math.floor(explicit)
      } else if (
        indent === baseIndent &&
        block.kind === 'ordered_list' &&
        block.startNumber !== undefined &&
        Number.isFinite(block.startNumber) &&
        block.startNumber >= 0
      ) {
        num = Math.floor(block.startNumber)
      } else {
        num = 1
      }
    } else {
      num = prev + 1
    }
    counters.set(indent, num)
    result.push(num)
  }

  return result
}

/**
 * Parse a Markdown (or MoreHelm Rich Document) string into a structured block
 * model with exact 1-based line numbers for comments and live cursors.
 */
export function parseRichDocument(source: string): RichDocumentModel {
  const normalized = source.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  let idx = 0
  let style: DocStyleSettings = { ...DEFAULT_DOC_STYLE }

  while (idx < lines.length && lines[idx]!.trim() === '') idx += 1
  if (idx < lines.length) {
    const docStyleRaw = parseJsonComment(lines[idx]!, DOC_STYLE_PREFIX)
    if (docStyleRaw) {
      style = sanitizeDocStyle(docStyleRaw)
      idx += 1
    }
  }

  const blocks: RichDocBlock[] = []
  let nextId = 1
  const makeId = () => `doc-b-${nextId++}`

  let pendingMeta: { role?: 'title'; style?: DocBlockStyle } | null = null
  const consumeMeta = () => {
    const m = pendingMeta
    pendingMeta = null
    return m
  }

  while (idx < lines.length) {
    const line = lines[idx]!
    const trimmed = line.trim()

    if (!trimmed) {
      idx += 1
      continue
    }

    // Per-block style metadata comment
    const blockMetaRaw = parseJsonComment(line, BLOCK_STYLE_PREFIX)
    if (blockMetaRaw) {
      pendingMeta = sanitizeBlockMeta(blockMetaRaw)
      idx += 1
      continue
    }

    const startLine = idx + 1

    // Fenced code block
    const fence = parseFenceOpener(line)
    if (fence) {
      const meta = consumeMeta()
      const codeLines: string[] = []
      idx += 1
      while (idx < lines.length && !isFenceCloser(lines[idx]!, fence.char, fence.length)) {
        codeLines.push(lines[idx]!)
        idx += 1
      }
      const endLine = Math.min(lines.length, idx + 1)
      if (idx < lines.length) idx += 1
      blocks.push({
        id: makeId(),
        kind: 'code',
        language: fence.language,
        text: codeLines.join('\n'),
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine,
      })
      continue
    }

    // Divider
    if (isDividerLine(line)) {
      const meta = consumeMeta()
      blocks.push({
        id: makeId(),
        kind: 'divider',
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: startLine,
      })
      idx += 1
      continue
    }

    // Pipe table
    if (trimmed.startsWith('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1]!)) {
      const meta = consumeMeta()
      const header = splitTableCells(line)
      const separatorLine = lines[idx + 1]!
      const rows: string[][] = []
      idx += 2
      while (idx < lines.length && lines[idx]!.trim().startsWith('|')) {
        const rowCells = splitTableCells(lines[idx]!)
        while (rowCells.length < header.length) rowCells.push('')
        rows.push(rowCells.slice(0, Math.max(header.length, rowCells.length)))
        idx += 1
      }
      const colCount = Math.max(
        header.length,
        rows.reduce((max, r) => Math.max(max, r.length), 0),
        1,
      )
      while (header.length < colCount) header.push('')
      const normalizedRows = rows.map((r) => {
        const next = [...r]
        while (next.length < colCount) next.push('')
        return next
      })
      const alignments = parseTableAlignments(separatorLine, colCount)
      blocks.push({
        id: makeId(),
        kind: 'table',
        header,
        rows: normalizedRows,
        ...(alignments ? { alignments } : {}),
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: idx,
      })
      continue
    }

    // Heading or Title
    const heading = parseHeadingLine(line)
    if (heading) {
      const meta = consumeMeta()
      const kind = headingKindForLevel(heading.level, meta?.role)
      blocks.push({
        id: makeId(),
        kind,
        text: heading.text,
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: startLine,
      })
      idx += 1
      continue
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const meta = consumeMeta()
      const quoteLines: string[] = []
      while (idx < lines.length && lines[idx]!.trim().startsWith('>')) {
        const t = lines[idx]!.trim()
        quoteLines.push(t.startsWith('> ') ? t.slice(2) : t.slice(1).trimStart())
        idx += 1
      }
      blocks.push({
        id: makeId(),
        kind: 'quote',
        text: quoteLines.join('\n'),
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: idx,
      })
      continue
    }

    // Checklist
    const firstCheck = parseChecklistLine(line)
    if (firstCheck) {
      const meta = consumeMeta()
      const rootIndent = firstCheck.indent
      const items: RichDocChecklistItem[] = [
        firstCheck.indent > 0
          ? { text: firstCheck.text, checked: firstCheck.checked, indent: firstCheck.indent }
          : { text: firstCheck.text, checked: firstCheck.checked },
      ]
      idx += 1
      while (idx < lines.length) {
        const nextLine = lines[idx]!
        const nextCheck = parseChecklistLine(nextLine)
        if (nextCheck) {
          items.push(
            nextCheck.indent > 0
              ? { text: nextCheck.text, checked: nextCheck.checked, indent: nextCheck.indent }
              : { text: nextCheck.text, checked: nextCheck.checked },
          )
          idx += 1
          continue
        }
        const nextBullet = parseBulletLine(nextLine)
        if (nextBullet && nextBullet.indent > rootIndent) {
          items.push({
            text: nextBullet.text,
            checked: false,
            indent: nextBullet.indent,
            itemKind: 'bullet',
          })
          idx += 1
          continue
        }
        const nextOrdered = parseOrderedLine(nextLine)
        if (nextOrdered && nextOrdered.indent > rootIndent) {
          items.push({
            text: nextOrdered.text,
            checked: false,
            indent: nextOrdered.indent,
            itemKind: 'ordered',
            itemNumber: nextOrdered.number,
          })
          idx += 1
          continue
        }
        break
      }
      blocks.push({
        id: makeId(),
        kind: 'checklist',
        items,
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: idx,
      })
      continue
    }

    // Bullet list
    const firstBullet = parseBulletLine(line)
    if (firstBullet !== null) {
      const meta = consumeMeta()
      const rootIndent = firstBullet.indent
      const items: string[] = [firstBullet.text]
      const itemIndents: number[] = [firstBullet.indent]
      const itemKinds: RichDocListItemKind[] = ['bullet']
      const itemNumbers: (number | undefined)[] = [undefined]
      const itemChecked: (boolean | undefined)[] = [undefined]
      idx += 1
      while (idx < lines.length) {
        const nextLine = lines[idx]!
        const nextBullet = parseBulletLine(nextLine)
        if (nextBullet !== null) {
          items.push(nextBullet.text)
          itemIndents.push(nextBullet.indent)
          itemKinds.push('bullet')
          itemNumbers.push(undefined)
          itemChecked.push(undefined)
          idx += 1
          continue
        }
        const nextOrdered = parseOrderedLine(nextLine)
        if (nextOrdered !== null && nextOrdered.indent > rootIndent) {
          items.push(nextOrdered.text)
          itemIndents.push(nextOrdered.indent)
          itemKinds.push('ordered')
          itemNumbers.push(nextOrdered.number)
          itemChecked.push(undefined)
          idx += 1
          continue
        }
        const nextCheck = parseChecklistLine(nextLine)
        if (nextCheck !== null && nextCheck.indent > rootIndent) {
          items.push(nextCheck.text)
          itemIndents.push(nextCheck.indent)
          itemKinds.push('checklist')
          itemNumbers.push(undefined)
          itemChecked.push(nextCheck.checked)
          idx += 1
          continue
        }
        break
      }
      const hasIndents = itemIndents.some((n) => n > 0)
      const hasMixedKinds = itemKinds.some((k) => k !== 'bullet')
      const hasNumbers = itemNumbers.some((n) => n !== undefined)
      const hasChecked = itemChecked.some((c) => c !== undefined)
      blocks.push({
        id: makeId(),
        kind: 'bullet_list',
        items,
        ...(hasIndents ? { itemIndents } : {}),
        ...(hasMixedKinds ? { itemKinds } : {}),
        ...(hasNumbers ? { itemNumbers } : {}),
        ...(hasChecked ? { itemChecked } : {}),
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: idx,
      })
      continue
    }

    // Ordered list
    const firstOrdered = parseOrderedLine(line)
    if (firstOrdered !== null) {
      const meta = consumeMeta()
      const rootIndent = firstOrdered.indent
      const items: string[] = [firstOrdered.text]
      const itemIndents: number[] = [firstOrdered.indent]
      const itemKinds: RichDocListItemKind[] = ['ordered']
      const itemNumbers: (number | undefined)[] = [firstOrdered.number]
      const itemChecked: (boolean | undefined)[] = [undefined]
      idx += 1
      while (idx < lines.length) {
        const nextLine = lines[idx]!
        const nextOrdered = parseOrderedLine(nextLine)
        if (nextOrdered !== null) {
          items.push(nextOrdered.text)
          itemIndents.push(nextOrdered.indent)
          itemKinds.push('ordered')
          itemNumbers.push(nextOrdered.number)
          itemChecked.push(undefined)
          idx += 1
          continue
        }
        const nextBullet = parseBulletLine(nextLine)
        if (nextBullet !== null && nextBullet.indent > rootIndent) {
          items.push(nextBullet.text)
          itemIndents.push(nextBullet.indent)
          itemKinds.push('bullet')
          itemNumbers.push(undefined)
          itemChecked.push(undefined)
          idx += 1
          continue
        }
        const nextCheck = parseChecklistLine(nextLine)
        if (nextCheck !== null && nextCheck.indent > rootIndent) {
          items.push(nextCheck.text)
          itemIndents.push(nextCheck.indent)
          itemKinds.push('checklist')
          itemNumbers.push(undefined)
          itemChecked.push(nextCheck.checked)
          idx += 1
          continue
        }
        break
      }
      const hasIndents = itemIndents.some((n) => n > 0)
      const hasMixedKinds = itemKinds.some((k) => k !== 'ordered')
      const hasChecked = itemChecked.some((c) => c !== undefined)
      const startNumber = firstOrdered.number !== 1 ? firstOrdered.number : undefined
      const defaultNumbers = computeOrderedListItemNumbers({
        kind: 'ordered_list',
        items,
        ...(startNumber !== undefined ? { startNumber } : {}),
        ...(hasIndents ? { itemIndents } : {}),
        ...(hasMixedKinds ? { itemKinds } : {}),
      })
      const needsExplicitNumbers = itemNumbers.some((n, i) => n !== undefined && n !== defaultNumbers[i])
      blocks.push({
        id: makeId(),
        kind: 'ordered_list',
        items,
        ...(startNumber !== undefined ? { startNumber } : {}),
        ...(hasIndents ? { itemIndents } : {}),
        ...(hasMixedKinds ? { itemKinds } : {}),
        ...(needsExplicitNumbers ? { itemNumbers } : {}),
        ...(hasChecked ? { itemChecked } : {}),
        ...(meta?.style ? { style: meta.style } : {}),
        startLine,
        endLine: idx,
      })
      continue
    }

    // Paragraph (coalesces contiguous plain lines until blank line or structural opener)
    const meta = consumeMeta()
    const paraLines: string[] = [line]
    idx += 1
    while (idx < lines.length) {
      const next = lines[idx]!
      const nextTrimmed = next.trim()
      if (
        !nextTrimmed ||
        parseJsonComment(next, BLOCK_STYLE_PREFIX) ||
        parseFenceOpener(next) ||
        isDividerLine(next) ||
        parseHeadingLine(next) ||
        nextTrimmed.startsWith('>') ||
        parseChecklistLine(next) ||
        parseBulletLine(next) !== null ||
        parseOrderedLine(next) !== null ||
        (nextTrimmed.startsWith('|') && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1]!))
      ) {
        break
      }
      paraLines.push(next)
      idx += 1
    }
    blocks.push({
      id: makeId(),
      kind: 'paragraph',
      text: paraLines.join('\n'),
      ...(meta?.style ? { style: meta.style } : {}),
      startLine,
      endLine: idx,
    })
  }

  return { style, blocks }
}

function serializeDocStyleHeader(style: DocStyleSettings): string | null {
  const diff: Record<string, unknown> = {}
  if (style.fontFamily !== DEFAULT_DOC_STYLE.fontFamily) diff.fontFamily = style.fontFamily
  if (style.fontSizePx !== DEFAULT_DOC_STYLE.fontSizePx) diff.fontSizePx = style.fontSizePx
  if (style.lineHeight !== DEFAULT_DOC_STYLE.lineHeight) diff.lineHeight = style.lineHeight
  if (style.pageMode !== DEFAULT_DOC_STYLE.pageMode) diff.pageMode = style.pageMode
  if (style.defaultAlign !== DEFAULT_DOC_STYLE.defaultAlign) diff.defaultAlign = style.defaultAlign
  if (Object.keys(diff).length === 0) return null
  return `${DOC_STYLE_PREFIX} ${JSON.stringify(diff)} -->`
}

function serializeBlockMetaHeader(block: RichDocBlock): string | null {
  const meta: Record<string, unknown> = {}
  if (block.kind === 'title') meta.role = 'title'
  if (block.style?.align) meta.align = block.style.align
  if (block.style?.color && block.style.color !== 'default') meta.color = block.style.color
  if (block.style?.highlight && block.style.highlight !== 'none') meta.highlight = block.style.highlight
  if (block.style?.fontSizePx !== undefined) meta.fontSizePx = block.style.fontSizePx
  if (Object.keys(meta).length === 0) return null
  return `${BLOCK_STYLE_PREFIX} ${JSON.stringify(meta)} -->`
}

function serializeBlockLines(block: RichDocBlock): string[] {
  const lines: string[] = []
  const blockHeader = serializeBlockMetaHeader(block)
  if (blockHeader) lines.push(blockHeader)

  switch (block.kind) {
    case 'title':
    case 'heading1':
      lines.push(`# ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'heading2':
      lines.push(`## ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'heading3':
      lines.push(`### ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'heading4':
      lines.push(`#### ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'heading5':
      lines.push(`##### ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'heading6':
      lines.push(`###### ${block.text.replace(/\r?\n/g, ' ').trim()}`)
      break
    case 'paragraph':
      lines.push(block.text)
      break
    case 'quote':
      lines.push(
        block.text
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n'),
      )
      break
    case 'code': {
      const fence = block.text.includes('```') ? '~~~~' : '```'
      lines.push(`${fence}${block.language}`)
      lines.push(block.text)
      lines.push(fence)
      break
    }
    case 'bullet_list':
    case 'ordered_list': {
      const numbers = computeOrderedListItemNumbers(block)
      lines.push(
        block.items
          .map((item, idx) => {
            const pad = ' '.repeat(Math.max(0, Math.min(24, block.itemIndents?.[idx] ?? 0)))
            const cleanText = item.replace(/\r?\n/g, ' ')
            const kind = block.itemKinds?.[idx] ?? (block.kind === 'ordered_list' ? 'ordered' : 'bullet')
            if (kind === 'ordered') {
              return `${pad}${numbers[idx] ?? idx + 1}. ${cleanText}`
            }
            if (kind === 'checklist') {
              const checked = block.itemChecked?.[idx] ? 'x' : ' '
              return `${pad}- [${checked}] ${cleanText}`
            }
            return `${pad}- ${cleanText}`
          })
          .join('\n'),
      )
      break
    }
    case 'checklist': {
      const counters = new Map<number, number>()
      lines.push(
        block.items
          .map((item) => {
            const indent = Math.max(0, Math.min(24, item.indent ?? 0))
            const pad = ' '.repeat(indent)
            const cleanText = item.text.replace(/\r?\n/g, ' ')
            for (const key of Array.from(counters.keys())) {
              if (key > indent) counters.delete(key)
            }
            if (item.itemKind === 'bullet') {
              return `${pad}- ${cleanText}`
            }
            if (item.itemKind === 'ordered') {
              const prev = counters.get(indent)
              const num =
                prev === undefined
                  ? item.itemNumber !== undefined && Number.isFinite(item.itemNumber) && item.itemNumber >= 0
                    ? Math.floor(item.itemNumber)
                    : 1
                  : prev + 1
              counters.set(indent, num)
              return `${pad}${num}. ${cleanText}`
            }
            return `${pad}- [${item.checked ? 'x' : ' '}] ${cleanText}`
          })
          .join('\n'),
      )
      break
    }
    case 'table': {
      const colCount = Math.max(
        block.header.length,
        block.rows.reduce((m, r) => Math.max(m, r.length), 0),
        1,
      )
      const headerRow = Array.from({ length: colCount }, (_, c) => escapeTableCell(block.header[c] ?? ''))
      const sepRow = Array.from({ length: colCount }, (_, c) => {
        const align = block.alignments?.[c] ?? 'none'
        if (align === 'left') return ':---'
        if (align === 'center') return ':---:'
        if (align === 'right') return '---:'
        return '---'
      })
      lines.push(`| ${headerRow.join(' | ')} |`)
      lines.push(`| ${sepRow.join(' | ')} |`)
      for (const row of block.rows) {
        const cells = Array.from({ length: colCount }, (_, c) => escapeTableCell(row[c] ?? ''))
        lines.push(`| ${cells.join(' | ')} |`)
      }
      break
    }
    case 'divider':
      lines.push('---')
      break
  }
  return lines
}

/**
 * Recompute 1-based inclusive `startLine`/`endLine` spans for every block in
 * `doc` while preserving each block's exact stable `id` and keeping empty
 * in-progress blocks intact during interactive editing.
 */
export function recomputeDocBlockLines(doc: RichDocumentModel): RichDocumentModel {
  let cursorLine = 1
  const docHeader = serializeDocStyleHeader(doc.style)
  if (docHeader) {
    cursorLine += 2 // header line + separating blank line
  }
  const blocks = doc.blocks.map((block) => {
    const serialized = serializeBlockLines(block).join('\n')
    const lineCount = Math.max(1, serialized.split('\n').length)
    const startLine = cursorLine
    const endLine = startLine + lineCount - 1
    cursorLine = endLine + 2 // blank line separator between blocks
    if (block.startLine === startLine && block.endLine === endLine) return block
    return { ...block, startLine, endLine }
  })
  return { ...doc, blocks }
}

/** Serialize a `RichDocumentModel` back to clean, deterministic Markdown. */
export function serializeRichDocument(doc: RichDocumentModel): string {
  const parts: string[] = []
  const docHeader = serializeDocStyleHeader(doc.style)
  if (docHeader) parts.push(docHeader)

  for (const block of doc.blocks) {
    // Skip transient empty unstyled paragraphs when other blocks exist so saved
    // Markdown stays spotless while interactive state keeps the block mounted.
    if (
      block.kind === 'paragraph' &&
      block.text.length === 0 &&
      !serializeBlockMetaHeader(block) &&
      doc.blocks.length > 1
    ) {
      continue
    }
    parts.push(serializeBlockLines(block).join('\n'))
  }

  return parts.join('\n\n')
}

/* ----------------------------------------------------- Safe Inline Runs -- */

/** Strictly allow only https://, http://, and mailto: URLs (blocks javascript:, data:, //). */
export function isSafeRichDocLinkUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2_048) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:')) {
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:'
    } catch {
      return false
    }
  }
  return false
}

interface InlineInherit {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: Exclude<DocTextColor, 'default'>
  highlight?: Exclude<DocHighlightColor, 'none'>
  href?: string
}

interface LastCloserIndex {
  code: number
  bold: number
  italic: number
  underline: number
  strike: number
  highlight: number
  hlEnd: number
  colorEnd: number
  linkMid: number
}

function buildLastClosers(text: string): LastCloserIndex {
  return {
    code: text.lastIndexOf('`'),
    bold: text.lastIndexOf('**'),
    italic: text.lastIndexOf('*'),
    underline: text.lastIndexOf('</u>'),
    strike: text.lastIndexOf('~~'),
    highlight: text.lastIndexOf('=='),
    hlEnd: text.lastIndexOf('[/hl]'),
    colorEnd: text.lastIndexOf('[/color]'),
    linkMid: text.lastIndexOf(']('),
  }
}

function parseInlineSegment(
  text: string,
  inherit: InlineInherit,
  depth: number,
  out: RichInlineRun[],
): void {
  if (!text) return
  if (depth >= MAX_INLINE_DEPTH) {
    out.push({ text, ...inherit })
    return
  }

  const last = buildLastClosers(text)
  let i = 0
  let plainStart = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out.push({ text: text.slice(plainStart, end), ...inherit })
    }
  }

  while (i < text.length) {
    const ch = text[i]!

    // Inline code: `code`
    if (ch === '`' && last.code > i) {
      const close = text.indexOf('`', i + 1)
      if (close > i + 1) {
        flushPlain(i)
        out.push({ text: text.slice(i + 1, close), ...inherit, code: true })
        i = close + 1
        plainStart = i
        continue
      }
    }

    // Bold: **text**
    if (ch === '*' && text[i + 1] === '*' && last.bold > i + 1) {
      const close = text.indexOf('**', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseInlineSegment(text.slice(i + 2, close), { ...inherit, bold: true }, depth + 1, out)
        i = close + 2
        plainStart = i
        continue
      }
    }

    // Italic: *text* (not **)
    if (ch === '*' && text[i + 1] !== '*' && last.italic > i) {
      const close = text.indexOf('*', i + 1)
      if (close > i + 1) {
        flushPlain(i)
        parseInlineSegment(text.slice(i + 1, close), { ...inherit, italic: true }, depth + 1, out)
        i = close + 1
        plainStart = i
        continue
      }
    }

    // Underline: <u>text</u>
    if (ch === '<' && text.startsWith('<u>', i) && last.underline > i + 2) {
      const close = text.indexOf('</u>', i + 3)
      if (close > i + 3) {
        flushPlain(i)
        parseInlineSegment(text.slice(i + 3, close), { ...inherit, underline: true }, depth + 1, out)
        i = close + 4
        plainStart = i
        continue
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && text[i + 1] === '~' && last.strike > i + 1) {
      const close = text.indexOf('~~', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseInlineSegment(text.slice(i + 2, close), { ...inherit, strike: true }, depth + 1, out)
        i = close + 2
        plainStart = i
        continue
      }
    }

    // Default yellow highlight: ==text==
    if (ch === '=' && text[i + 1] === '=' && last.highlight > i + 1) {
      const close = text.indexOf('==', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        parseInlineSegment(
          text.slice(i + 2, close),
          { ...inherit, highlight: 'yellow' },
          depth + 1,
          out,
        )
        i = close + 2
        plainStart = i
        continue
      }
    }

    // Named text color: [color:blue]...[/color]
    if (ch === '[' && text.startsWith('[color:', i) && last.colorEnd > i + 7) {
      const closeBracket = text.indexOf(']', i + 7)
      if (closeBracket > i + 7 && closeBracket - (i + 7) <= 16) {
        const token = text.slice(i + 7, closeBracket)
        if (VALID_TEXT_COLORS.has(token) && token !== 'default') {
          const closeTag = text.indexOf('[/color]', closeBracket + 1)
          if (closeTag > closeBracket + 1) {
            flushPlain(i)
            parseInlineSegment(
              text.slice(closeBracket + 1, closeTag),
              { ...inherit, color: token as Exclude<DocTextColor, 'default'> },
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

    // Named highlight color: [hl:green]...[/hl]
    if (ch === '[' && text.startsWith('[hl:', i) && last.hlEnd > i + 4) {
      const closeBracket = text.indexOf(']', i + 4)
      if (closeBracket > i + 4 && closeBracket - (i + 4) <= 16) {
        const token = text.slice(i + 4, closeBracket)
        if (VALID_HIGHLIGHTS.has(token) && token !== 'none') {
          const closeTag = text.indexOf('[/hl]', closeBracket + 1)
          if (closeTag > closeBracket + 1) {
            flushPlain(i)
            parseInlineSegment(
              text.slice(closeBracket + 1, closeTag),
              { ...inherit, highlight: token as Exclude<DocHighlightColor, 'none'> },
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

    // Markdown link: [label](url)
    if (ch === '[' && last.linkMid > i) {
      const mid = text.indexOf('](', i + 1)
      if (mid > i + 1) {
        const closeParen = text.indexOf(')', mid + 2)
        if (closeParen > mid + 2) {
          const label = text.slice(i + 1, mid)
          const rawUrl = text.slice(mid + 2, closeParen).trim()
          if (!label.includes('\n') && !rawUrl.includes('\n')) {
            flushPlain(i)
            if (isSafeRichDocLinkUrl(rawUrl)) {
              parseInlineSegment(label, { ...inherit, href: rawUrl }, depth + 1, out)
            } else {
              // Unsafe URL degrades safely to plain label text (zero href).
              parseInlineSegment(label, inherit, depth + 1, out)
            }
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

/** Parse inline rich-text tokens into flat styled React-renderable runs in O(N) time. */
export function parseRichInlineRuns(text: string): RichInlineRun[] {
  const runs: RichInlineRun[] = []
  parseInlineSegment(text, {}, 0, runs)
  return runs
}

/* ------------------------------------------------ Formatting Mutators -- */

export type InlineWrapCommand =
  | { kind: 'bold' }
  | { kind: 'italic' }
  | { kind: 'underline' }
  | { kind: 'strike' }
  | { kind: 'code' }
  | { kind: 'color'; color: DocTextColor }
  | { kind: 'highlight'; highlight: DocHighlightColor }

function delimitersForCommand(cmd: InlineWrapCommand): { open: string; close: string; placeholder: string } | null {
  switch (cmd.kind) {
    case 'bold':
      return { open: '**', close: '**', placeholder: 'bold text' }
    case 'italic':
      return { open: '*', close: '*', placeholder: 'italic text' }
    case 'underline':
      return { open: '<u>', close: '</u>', placeholder: 'underlined text' }
    case 'strike':
      return { open: '~~', close: '~~', placeholder: 'strikethrough' }
    case 'code':
      return { open: '`', close: '`', placeholder: 'code' }
    case 'color':
      if (cmd.color === 'default') return null
      return { open: `[color:${cmd.color}]`, close: '[/color]', placeholder: 'colored text' }
    case 'highlight':
      if (cmd.highlight === 'none') return null
      if (cmd.highlight === 'yellow') return { open: '==', close: '==', placeholder: 'highlighted' }
      return { open: `[hl:${cmd.highlight}]`, close: '[/hl]', placeholder: 'highlighted' }
  }
}

/** Toggle wrapping around a selection `[start, end]` inside a block's text. */
export function toggleInlineWrap(
  text: string,
  start: number,
  end: number,
  cmd: InlineWrapCommand,
): { text: string; selectionStart: number; selectionEnd: number } {
  const s = Math.max(0, Math.min(text.length, Math.min(start, end)))
  const e = Math.max(0, Math.min(text.length, Math.max(start, end)))
  const delims = delimitersForCommand(cmd)
  if (!delims) {
    return clearInlineFormatting(text, s, e)
  }
  const { open, close, placeholder } = delims
  const selected = text.slice(s, e)

  // Already wrapped inside the selection: unwrap cleanly.
  if (selected.startsWith(open) && selected.endsWith(close) && selected.length >= open.length + close.length) {
    const inner = selected.slice(open.length, selected.length - close.length)
    const next = text.slice(0, s) + inner + text.slice(e)
    return { text: next, selectionStart: s, selectionEnd: s + inner.length }
  }

  // Already wrapped immediately around the selection: unwrap cleanly.
  if (
    s >= open.length &&
    text.slice(s - open.length, s) === open &&
    text.slice(e, e + close.length) === close
  ) {
    const next = text.slice(0, s - open.length) + selected + text.slice(e + close.length)
    return {
      text: next,
      selectionStart: s - open.length,
      selectionEnd: s - open.length + selected.length,
    }
  }

  if (s === e) {
    const inserted = `${open}${placeholder}${close}`
    const next = text.slice(0, s) + inserted + text.slice(e)
    return {
      text: next,
      selectionStart: s + open.length,
      selectionEnd: s + open.length + placeholder.length,
    }
  }

  const wrapped = `${open}${selected}${close}`
  const next = text.slice(0, s) + wrapped + text.slice(e)
  return { text: next, selectionStart: s, selectionEnd: s + wrapped.length }
}

/** Insert a validated link `[label](url)` at `[start, end]`; throws on unsafe URL schemes. */
export function insertSafeLink(
  text: string,
  start: number,
  end: number,
  label: string,
  url: string,
): { text: string; selectionStart: number; selectionEnd: number } {
  const cleanUrl = url.trim()
  if (!isSafeRichDocLinkUrl(cleanUrl)) {
    throw new Error('Only https://, http://, and mailto: links are allowed')
  }
  const s = Math.max(0, Math.min(text.length, Math.min(start, end)))
  const e = Math.max(0, Math.min(text.length, Math.max(start, end)))
  const cleanLabel = (label.trim() || text.slice(s, e).trim() || cleanUrl).replaceAll('[', '').replaceAll(']', '')
  const token = `[${cleanLabel}](${cleanUrl})`
  const next = text.slice(0, s) + token + text.slice(e)
  return { text: next, selectionStart: s, selectionEnd: s + token.length }
}

/** Strip inline rich formatting markers to plain text within `[start, end]` (or entire string if collapsed). */
export function clearInlineFormatting(
  text: string,
  start: number,
  end: number,
): { text: string; selectionStart: number; selectionEnd: number } {
  const s = Math.max(0, Math.min(text.length, Math.min(start, end)))
  const e = Math.max(0, Math.min(text.length, Math.max(start, end)))
  const targetStart = s === e ? 0 : s
  const targetEnd = s === e ? text.length : e
  const plain = parseRichInlineRuns(text.slice(targetStart, targetEnd))
    .map((r) => r.text)
    .join('')
  const next = text.slice(0, targetStart) + plain + text.slice(targetEnd)
  return { text: next, selectionStart: targetStart, selectionEnd: targetStart + plain.length }
}

/** Convert a block cleanly between text/heading/list/quote/code/checklist kinds without losing content. */
export function convertBlockKind(block: RichDocBlock, nextKind: RichDocBlockKind): RichDocBlock {
  if (block.kind === nextKind) return block

  const extractLines = (): string[] => {
    switch (block.kind) {
      case 'title':
      case 'heading1':
      case 'heading2':
      case 'heading3':
      case 'heading4':
      case 'heading5':
      case 'heading6':
      case 'paragraph':
      case 'quote':
      case 'code':
        return block.text.split('\n').filter((l, idx, arr) => l.length > 0 || arr.length === 1)
      case 'bullet_list':
      case 'ordered_list':
        return block.items.length > 0 ? [...block.items] : ['']
      case 'checklist':
        return block.items.length > 0 ? block.items.map((i) => i.text) : ['']
      case 'table':
        return [block.header.join(' | '), ...block.rows.map((r) => r.join(' | '))]
      case 'divider':
        return ['']
    }
  }

  const extractIndents = (): number[] | undefined => {
    if (block.kind === 'bullet_list' || block.kind === 'ordered_list') {
      return block.itemIndents ? [...block.itemIndents] : undefined
    }
    if (block.kind === 'checklist') {
      const indents = block.items.map((i) => i.indent ?? 0)
      return indents.some((n) => n > 0) ? indents : undefined
    }
    return undefined
  }

  const lines = extractLines()
  const preservedIndents = extractIndents()
  const base = {
    id: block.id,
    ...(block.style ? { style: block.style } : {}),
    startLine: block.startLine,
    endLine: block.endLine,
  }

  switch (nextKind) {
    case 'title':
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4':
    case 'heading5':
    case 'heading6':
      return { ...base, kind: nextKind, text: lines.join(' ').trim() }
    case 'paragraph':
    case 'quote':
      return { ...base, kind: nextKind, text: lines.join('\n') }
    case 'code':
      return { ...base, kind: 'code', language: '', text: lines.join('\n') }
    case 'bullet_list':
    case 'ordered_list': {
      const nextItems = lines.length > 0 ? lines : ['']
      const indents =
        preservedIndents && preservedIndents.length === nextItems.length && preservedIndents.some((n) => n > 0)
          ? preservedIndents
          : undefined
      return {
        ...base,
        kind: nextKind,
        items: nextItems,
        ...(indents ? { itemIndents: indents } : {}),
      }
    }
    case 'checklist':
      return {
        ...base,
        kind: 'checklist',
        items: (lines.length > 0 ? lines : ['']).map((text, idx) => {
          const indent = preservedIndents?.[idx] ?? 0
          return indent > 0 ? { text, checked: false, indent } : { text, checked: false }
        }),
      }
    case 'table':
      return {
        ...base,
        kind: 'table',
        header: ['Column 1', 'Column 2', 'Column 3'],
        rows: [
          [lines[0] ?? '', '', ''],
          ['', '', ''],
        ],
      }
    case 'divider':
      return { ...base, kind: 'divider' }
  }
}

/** Strip MoreHelm style comments and inline color/highlight markers for clean AI prompts or plain copy. */
export function stripDocStyleComments(source: string): string {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const kept: string[] = []
  for (const line of lines) {
    if (parseJsonComment(line, DOC_STYLE_PREFIX) || parseJsonComment(line, BLOCK_STYLE_PREFIX)) {
      continue
    }
    const runs = parseRichInlineRuns(line)
    kept.push(runs.map((r) => r.text).join(''))
  }
  return kept.join('\n').trim()
}

/** Count visible words and characters in a parsed document (excluding formatting markup & comments). */
export function countDocumentWordsAndChars(doc: RichDocumentModel): { words: number; chars: number } {
  const chunks: string[] = []
  for (const block of doc.blocks) {
    switch (block.kind) {
      case 'title':
      case 'heading1':
      case 'heading2':
      case 'heading3':
      case 'heading4':
      case 'heading5':
      case 'heading6':
      case 'paragraph':
      case 'quote':
        chunks.push(parseRichInlineRuns(block.text).map((r) => r.text).join(''))
        break
      case 'code':
        chunks.push(block.text)
        break
      case 'bullet_list':
      case 'ordered_list':
        for (const item of block.items) {
          chunks.push(parseRichInlineRuns(item).map((r) => r.text).join(''))
        }
        break
      case 'checklist':
        for (const item of block.items) {
          chunks.push(parseRichInlineRuns(item.text).map((r) => r.text).join(''))
        }
        break
      case 'table':
        for (const h of block.header) chunks.push(parseRichInlineRuns(h).map((r) => r.text).join(''))
        for (const row of block.rows) {
          for (const c of row) chunks.push(parseRichInlineRuns(c).map((r) => r.text).join(''))
        }
        break
      case 'divider':
        break
    }
  }
  const plain = chunks.join('\n')
  const chars = plain.replace(/\s+/g, ' ').trim().length
  const words = plain
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0).length
  return { words, chars }
}
