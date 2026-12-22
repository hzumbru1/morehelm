import { useMemo } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { isMarkdownFenceClose, matchMarkdownFence, splitMarkdownTableRow } from '@overseeker/shared'
import { OfflineChartView, OfflineMermaidView } from './OfflineDiagrams.js'

/**
 * Minimal markdown renderer producing React elements only (extracted
 * from Artifacts.tsx so the artifact views and the library share it).
 * Supports headings, paragraphs, bullet/numbered lists, blockquotes,
 * fenced code blocks, horizontal rules, pipe tables, and inline
 * code/bold/italic/links. Links render only for http(s)/mailto hrefs;
 * images render as their alt text (no external loads). Everything
 * else is literal text — React escapes it, so markup in the source
 * can never become DOM. There is no HTML parsing step at all.
 */
export function MarkdownView({ source }: { source: string }) {
  const blocks = useMemo(() => renderMarkdownBlocks(source), [source])
  return <>{blocks}</>
}

const TABLE_SEPARATOR_CHARS_RE = /^[\s:|-]+$/
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})$/

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.length > 0 && trimmed.includes('-') && TABLE_SEPARATOR_CHARS_RE.test(trimmed)
}

function isHorizontalRuleLine(line: string): boolean {
  return HR_RE.test(line.trim())
}

function tableAlignments(separator: string): CSSProperties['textAlign'][] {
  return splitMarkdownTableRow(separator).map((cell) => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function renderMarkdownBlocks(source: string): ReactNode[] {
  const lines = source.split('\n')
  const blocks: ReactNode[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let quote: string[] = []
  let code: string[] | null = null
  let codeLang = ''
  let fenceChar: '`' | '~' = '`'
  let fenceLen = 0
  let key = 0

  const pushCodeFence = (linesArr: string[], lang: string) => {
    const raw = linesArr.join('\n')
    if (lang === 'chart') {
      blocks.push(<OfflineChartView key={key++} source={raw} />)
      return
    }
    if (lang === 'mermaid') {
      blocks.push(<OfflineMermaidView key={key++} source={raw} />)
      return
    }
    blocks.push(
      <pre key={key++}>
        <code>{raw}</code>
      </pre>,
    )
  }

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push(<p key={key++}>{renderInline(paragraph.join(' '))}</p>)
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      const items = list.items.map((item, i) => <li key={i}>{renderInline(item)}</li>)
      blocks.push(list.ordered ? <ol key={key++}>{items}</ol> : <ul key={key++}>{items}</ul>)
      list = null
    }
  }
  const flushQuote = () => {
    if (quote.length > 0) {
      blocks.push(<blockquote key={key++}>{renderInline(quote.join(' '))}</blockquote>)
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
      // Fence open/close follow the shared rule (packages/shared), the
      // same one the extractor, the slides splitter and the export
      // renderer use: a fence closes only on a line of the same marker
      // char, at least the opener's length, with no info string — so a
      // code block containing a fence line of the other marker (or a
      // shorter one) stays one block here too.
      if (isMarkdownFenceClose(line, fenceChar, fenceLen)) {
        pushCodeFence(code, codeLang)
        code = null
        codeLang = ''
      } else {
        code.push(line)
      }
      continue
    }
    const fence = matchMarkdownFence(line)
    if (fence) {
      flushAll()
      code = []
      codeLang = (fence.info.split(/\s+/)[0] ?? '').toLowerCase()
      fenceChar = fence.char
      fenceLen = fence.length
      continue
    }
    // Pipe table: a row line followed by a dash separator line.
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      flushAll()
      const header = splitMarkdownTableRow(line)
      const alignments = tableAlignments(lines[i + 1]!)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i]!.trim().startsWith('|')) {
        rows.push(splitMarkdownTableRow(lines[i]!))
        i++
      }
      i--
      blocks.push(
        <div className="md-table-wrap" key={key++}>
          <table className="md-table">
            <thead>
              <tr>
                {header.map((cell, c) => (
                  <th key={c} style={{ textAlign: alignments[c] ?? 'left' }}>
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {header.map((_, c) => (
                    <td key={c} style={{ textAlign: alignments[c] ?? 'left' }}>
                      {renderInline(row[c] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      flushAll()
      const level = heading[1].length
      const text = renderInline(heading[2])
      if (level === 1) blocks.push(<h1 key={key++}>{text}</h1>)
      else if (level === 2) blocks.push(<h2 key={key++}>{text}</h2>)
      else if (level === 3) blocks.push(<h3 key={key++}>{text}</h3>)
      else blocks.push(<h4 key={key++}>{text}</h4>)
      continue
    }
    if (isHorizontalRuleLine(line)) {
      flushAll()
      blocks.push(<hr key={key++} />)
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
  if (code !== null) {
    pushCodeFence(code, codeLang)
  }
  flushAll()
  return blocks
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

/** Inline markdown: code, bold, italic, links. Unmatched text stays literal. */
function renderInline(text: string, depth = 0): ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH) return text.length > 0 ? [text] : []
  const nodes: ReactNode[] = []
  let key = 0
  for (const token of scanInlineTokens(text)) {
    if (token.type === 'text') {
      nodes.push(token.text)
    } else if (token.type === 'code') {
      nodes.push(<code key={key++}>{token.text}</code>)
    } else if (token.type === 'bold') {
      nodes.push(<strong key={key++}>{renderInline(token.text, depth + 1)}</strong>)
    } else if (token.type === 'italic') {
      nodes.push(<em key={key++}>{renderInline(token.text, depth + 1)}</em>)
    } else if (/^(https?:\/\/|mailto:)/i.test(token.href)) {
      nodes.push(
        <a key={key++} href={token.href} target="_blank" rel="noreferrer noopener">
          {token.label}
        </a>,
      )
    } else {
      // Non-web hrefs (javascript:, data:, relative) render as text.
      nodes.push(token.label)
    }
  }
  return nodes
}
