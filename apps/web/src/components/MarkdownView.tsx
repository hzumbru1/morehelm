import { useCallback, useMemo, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { Artifact } from '@morehelm/shared'
import {
  ARTIFACT_LANGUAGES,
  isMarkdownFenceClose,
  matchMarkdownFence,
  splitMarkdownTableRow,
} from '@morehelm/shared'
import {
  InlineArtifactCard,
  computeArtifactVersions,
} from './InlineArtifactCard.js'
import { CodeBlock } from './CodeBlock.js'
import { SkillCard } from './SkillCard.js'
import { OfflineChartView, OfflineMermaidView } from './OfflineDiagrams.js'

export interface MarkdownViewProps {
  source: string
  /** Extracted artifacts available for inline card rendering (per-message or conversation-wide). */
  artifacts?: Artifact[]
  /** Currently open/selected artifact ID in the right-hand Artifacts panel. */
  activeArtifactId?: string | null
  /** Called when the user opens an inline artifact card. */
  onOpenArtifact?: (artifact: Artifact) => void
  /**
   * Whether to collapse matching artifact fenced blocks into InlineArtifactCard.
   * Defaults to `false` unless `onOpenArtifact` is passed and matching `artifacts` exist.
   */
  collapseArtifacts?: boolean
  /** Optional message ID to disambiguate matching when `artifacts` spans the full conversation. */
  messageId?: string
  /**
   * How many of the message's artifacts come before `source`, when `source` is
   * only a later stretch of the message's text. Used together with `messageId`.
   */
  artifactOffset?: number
  /** True only while this message is actively streaming in-flight. */
  streaming?: boolean
  /** Optional download callback forwarded to InlineArtifactCard (defaults to `downloadArtifactFile`). */
  onDownloadArtifact?: (artifact: Artifact) => void
}

/**
 * Threshold above which `code`-kind fenced blocks collapse into an inline
 * artifact card. Shorter code snippets (e.g. a 2-line shell command) stay
 * readable verbatim inline; structured/renderable kinds (HTML, SVG, Document,
 * Markdown, Sheet, Slides, App, 3D Model) always render as inline cards.
 */
const INLINE_CODE_CARD_MIN_LINES = 10
const INLINE_CODE_CARD_MIN_CHARS = 360

/**
 * Minimal markdown renderer producing React elements only (extracted
 * from Artifacts.tsx so the artifact views and the library share it).
 * Supports headings, paragraphs, bullet/numbered lists, blockquotes,
 * fenced code blocks (with optional Claude Desktop-style inline artifact
 * cards), horizontal rules, pipe tables, and inline code/bold/italic/links.
 * Links render only for http(s)/mailto hrefs; images render as their alt
 * text (no external loads). Everything else is literal text — React escapes
 * it, so markup in the source can never become DOM. There is no HTML parsing
 * step at all.
 */
export function MarkdownView({
  source,
  artifacts,
  activeArtifactId = null,
  onOpenArtifact,
  collapseArtifacts,
  messageId,
  artifactOffset = 0,
  streaming,
  onDownloadArtifact,
}: MarkdownViewProps) {
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({})

  const toggleSource = useCallback((artifactId: string) => {
    setExpandedSources((prev) => ({
      ...prev,
      [artifactId]: !prev[artifactId],
    }))
  }, [])

  const parsedBlocks = useMemo(() => parseMarkdownBlocks(source), [source])

  const shouldCollapse =
    collapseArtifacts !== undefined
      ? collapseArtifacts && Boolean(onOpenArtifact)
      : Boolean(onOpenArtifact && artifacts && artifacts.length > 0)

  const isMessageStreaming = streaming ?? messageId === 'streaming'

  const matchedArtifacts = useMemo(() => {
    if (!shouldCollapse || !artifacts || artifacts.length === 0) {
      return new Map<number, Artifact>()
    }
    return matchFenceArtifacts(
      parsedBlocks,
      artifacts,
      messageId,
      isMessageStreaming,
      artifactOffset,
    )
  }, [shouldCollapse, parsedBlocks, artifacts, messageId, isMessageStreaming, artifactOffset])

  const artifactVersions = useMemo(() => {
    if (!shouldCollapse || !artifacts || artifacts.length === 0) {
      return new Map<string, { version: number; totalVersions: number }>()
    }
    return computeArtifactVersions(artifacts)
  }, [shouldCollapse, artifacts])

  const renderedBlocks = useMemo(
    () =>
      renderParsedBlocks(parsedBlocks, {
        shouldCollapse,
        matchedArtifacts,
        artifactVersions,
        activeArtifactId,
        isMessageStreaming,
        onOpenArtifact,
        onDownloadArtifact,
        expandedSources,
        onToggleSource: toggleSource,
      }),
    [
      parsedBlocks,
      shouldCollapse,
      matchedArtifacts,
      artifactVersions,
      activeArtifactId,
      isMessageStreaming,
      onOpenArtifact,
      onDownloadArtifact,
      expandedSources,
      toggleSource,
    ],
  )

  return <>{renderedBlocks}</>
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

/**
 * Mirror `packages/shared/src/artifacts.ts` fence language normalization so
 * inline card matching never drifts from `extractArtifacts`.
 */
function normalizeFenceLanguage(info: string): string {
  let value = info
  if (value.endsWith('}')) {
    const openIdx = value.lastIndexOf('{')
    if (openIdx !== -1 && value.indexOf('}', openIdx + 1) === value.length - 1) {
      value = value.slice(0, openIdx)
    }
  }
  let end = value.length
  while (end > 0) {
    const code = value.charCodeAt(end - 1)
    const isAllowed =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 43 ||
      code === 35 ||
      code === 46 ||
      code === 45
    if (isAllowed) break
    end -= 1
  }
  return value.slice(0, end).toLowerCase()
}

type ParsedBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'heading'; level: number; text: string }
  | { type: 'hr' }
  | {
      type: 'table'
      header: string[]
      alignments: CSSProperties['textAlign'][]
      rows: string[][]
    }
  | {
      type: 'fence'
      lang: string
      canonicalLang?: string
      artifactOrdinal: number | null
      raw: string
      closed: boolean
    }

function parseMarkdownBlocks(source: string): ParsedBlock[] {
  const lines = source.split('\n')
  const blocks: ParsedBlock[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let quote: string[] = []
  let code: string[] | null = null
  let codeLang = ''
  let codeCanonical: string | undefined
  let fenceChar: '`' | '~' = '`'
  let fenceLen = 0
  let artifactOrdinal = 0

  const pushCodeFence = (linesArr: string[], lang: string, canonical: string | undefined, closed: boolean) => {
    const raw = linesArr.join('\n')
    const ordinal = canonical ? artifactOrdinal++ : null
    blocks.push({
      type: 'fence',
      lang,
      canonicalLang: canonical,
      artifactOrdinal: ordinal,
      raw,
      closed,
    })
  }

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
      // Fence open/close follow the shared rule (packages/shared), the
      // same one the extractor, the slides splitter and the export
      // renderer use: a fence closes only on a line of the same marker
      // char, at least the opener's length, with no info string — so a
      // code block containing a fence line of the other marker (or a
      // shorter one) stays one block here too.
      if (isMarkdownFenceClose(line, fenceChar, fenceLen)) {
        pushCodeFence(code, codeLang, codeCanonical, true)
        code = null
        codeLang = ''
        codeCanonical = undefined
      } else {
        code.push(line)
      }
      continue
    }
    const fence = matchMarkdownFence(line)
    if (fence) {
      flushAll()
      code = []
      const firstWord = fence.info.split(/\s+/)[0] ?? ''
      codeLang = firstWord.toLowerCase()
      const normalized = normalizeFenceLanguage(firstWord)
      codeCanonical = ARTIFACT_LANGUAGES[normalized]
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
      blocks.push({ type: 'table', header, alignments, rows })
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
  if (code !== null) {
    // Unterminated fence (in-flight streaming response): preserve as open fence.
    pushCodeFence(code, codeLang, codeCanonical, false)
  }
  flushAll()
  return blocks
}

interface IndexedArtifactFence {
  blockIndex: number
  canonicalLang: string
  artifactOrdinal: number
  raw: string
  closed: boolean
}

function matchFenceArtifacts(
  blocks: readonly ParsedBlock[],
  artifacts: readonly Artifact[],
  messageId?: string,
  isMessageStreaming = false,
  artifactOffset = 0,
): Map<number, Artifact> {
  const matched = new Map<number, Artifact>()
  const fences: IndexedArtifactFence[] = []
  blocks.forEach((block, blockIndex) => {
    if (block.type === 'fence' && block.canonicalLang && block.artifactOrdinal !== null) {
      fences.push({
        blockIndex,
        canonicalLang: block.canonicalLang,
        artifactOrdinal: block.artifactOrdinal,
        raw: block.raw,
        closed: block.closed,
      })
    }
  })
  if (fences.length === 0 || artifacts.length === 0) return matched

  const pool = messageId
    ? artifacts.filter((item) => item.messageId === messageId)
    : artifacts
  const effectivePool =
    pool.length === 0
      ? artifacts
      : messageId
        ? pool.slice(artifactOffset, artifactOffset + fences.length)
        : pool
  const hasStreamingFence = isMessageStreaming && fences.some((fence) => !fence.closed)

  // Group artifacts by messageId so a whole-conversation artifacts array maps
  // cleanly to this message's contiguous artifact slice.
  const groups: Artifact[][] = []
  const groupIndexByMsg = new Map<string, number>()
  for (const artifact of effectivePool) {
    const key = artifact.messageId ?? '__ungrouped__'
    let idx = groupIndexByMsg.get(key)
    if (idx === undefined) {
      idx = groups.length
      groupIndexByMsg.set(key, idx)
      groups.push([])
    }
    groups[idx]!.push(artifact)
  }

  // Prefer an exact whole-message group match (searching from newest when streaming).
  const orderedGroups = hasStreamingFence ? [...groups].reverse() : groups
  for (const group of orderedGroups) {
    if (group.length !== fences.length) continue
    let allMatch = true
    for (let i = 0; i < fences.length; i += 1) {
      const f = fences[i]!
      const a = group[i]!
      if (a.language !== f.canonicalLang || a.content !== f.raw) {
        allMatch = false
        break
      }
    }
    if (allMatch) {
      for (let i = 0; i < fences.length; i += 1) {
        matched.set(fences[i]!.blockIndex, group[i]!)
      }
      return matched
    }
  }

  // Fallback per-fence matching (handles subsets or slight streaming drift).
  const used = new Set<number>()
  const searchOrder = hasStreamingFence
    ? Array.from({ length: effectivePool.length }, (_, i) => effectivePool.length - 1 - i)
    : Array.from({ length: effectivePool.length }, (_, i) => i)

  for (const f of fences) {
    let foundIdx = -1
    for (const idx of searchOrder) {
      if (used.has(idx)) continue
      const candidate = effectivePool[idx]!
      if (candidate.language === f.canonicalLang && candidate.content === f.raw) {
        foundIdx = idx
        break
      }
    }
    if (foundIdx === -1 && isMessageStreaming && !f.closed) {
      // Streaming partial fence: match by ordinal + language, preferring streaming id.
      for (const idx of searchOrder) {
        if (used.has(idx)) continue
        const candidate = effectivePool[idx]!
        if (
          candidate.language === f.canonicalLang &&
          candidate.id.endsWith(`#artifact-${artifactOffset + f.artifactOrdinal}`)
        ) {
          foundIdx = idx
          if (candidate.messageId === 'streaming') break
        }
      }
    }
    if (foundIdx !== -1) {
      used.add(foundIdx)
      matched.set(f.blockIndex, effectivePool[foundIdx]!)
    }
  }

  return matched
}

function shouldRenderAsInlineCard(artifact: Artifact, raw: string): boolean {
  // Always collapse renderable/rich artifacts (HTML, App, SVG, Document,
  // Markdown, Sheet, Slides, 3D Model) immediately — including while streaming.
  if (artifact.kind !== 'code') return true
  const lineCount = raw.length === 0 ? 0 : raw.split('\n').length
  return lineCount >= INLINE_CODE_CARD_MIN_LINES || raw.length >= INLINE_CODE_CARD_MIN_CHARS
}

interface RenderBlocksOptions {
  shouldCollapse: boolean
  matchedArtifacts: ReadonlyMap<number, Artifact>
  artifactVersions: ReadonlyMap<string, { version: number; totalVersions: number }>
  activeArtifactId: string | null
  isMessageStreaming: boolean
  onOpenArtifact?: (artifact: Artifact) => void
  onDownloadArtifact?: (artifact: Artifact) => void
  expandedSources: Readonly<Record<string, boolean>>
  onToggleSource: (artifactId: string) => void
}

function renderParsedBlocks(
  parsedBlocks: readonly ParsedBlock[],
  options: RenderBlocksOptions,
): ReactNode[] {
  const nodes: ReactNode[] = []

  parsedBlocks.forEach((block, idx) => {
    switch (block.type) {
      case 'paragraph':
        nodes.push(<p key={idx}>{renderInline(block.text)}</p>)
        break
      case 'list': {
        const items = block.items.map((item, i) => <li key={i}>{renderInline(item)}</li>)
        nodes.push(block.ordered ? <ol key={idx}>{items}</ol> : <ul key={idx}>{items}</ul>)
        break
      }
      case 'quote':
        nodes.push(<blockquote key={idx}>{renderInline(block.text)}</blockquote>)
        break
      case 'heading': {
        const text = renderInline(block.text)
        if (block.level === 1) nodes.push(<h1 key={idx}>{text}</h1>)
        else if (block.level === 2) nodes.push(<h2 key={idx}>{text}</h2>)
        else if (block.level === 3) nodes.push(<h3 key={idx}>{text}</h3>)
        else nodes.push(<h4 key={idx}>{text}</h4>)
        break
      }
      case 'hr':
        nodes.push(<hr key={idx} />)
        break
      case 'table':
        nodes.push(
          <div className="md-table-wrap" key={idx}>
            <table className="md-table">
              <thead>
                <tr>
                  {block.header.map((cell, c) => (
                    <th key={c} style={{ textAlign: block.alignments[c] ?? 'left' }}>
                      {renderInline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {block.header.map((_, c) => (
                      <td key={c} style={{ textAlign: block.alignments[c] ?? 'left' }}>
                        {renderInline(row[c] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )
        break
      case 'fence': {
        if (block.lang === 'chart') {
          nodes.push(<OfflineChartView key={idx} source={block.raw} />)
          break
        }
        if (block.lang === 'mermaid') {
          nodes.push(<OfflineMermaidView key={idx} source={block.raw} />)
          break
        }

        if (block.lang === 'skill' && block.closed) {
          nodes.push(<SkillCard key={idx} content={block.raw} />)
          break
        }

        const matched = options.shouldCollapse ? options.matchedArtifacts.get(idx) : undefined
        if (matched && options.onOpenArtifact && shouldRenderAsInlineCard(matched, block.raw)) {
          const versionInfo = options.artifactVersions.get(matched.id)
          const showSource = Boolean(options.expandedSources[matched.id])
          const isStreaming = !block.closed && options.isMessageStreaming
          nodes.push(
            <div className="inline-artifact-block" key={`artifact-${matched.id}`}>
              <InlineArtifactCard
                artifact={matched}
                version={versionInfo?.version}
                totalVersions={versionInfo?.totalVersions}
                active={options.activeArtifactId === matched.id}
                streaming={isStreaming}
                onOpen={options.onOpenArtifact}
                onDownload={options.onDownloadArtifact}
                showSource={showSource}
                onToggleSource={() => options.onToggleSource(matched.id)}
              />
              {showSource ? (
                <div className="inline-artifact-source">
                  <pre>
                    <code>{block.raw}</code>
                  </pre>
                </div>
              ) : null}
            </div>,
          )
          break
        }

        nodes.push(
          <CodeBlock
            key={idx}
            code={block.raw}
            lang={block.lang}
            complete={block.closed || !options.isMessageStreaming}
          />,
        )
        break
      }
    }
  })

  return nodes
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
