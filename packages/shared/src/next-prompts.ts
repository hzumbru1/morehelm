/**
 * Optional closing `<morehelm-next-prompts>...</morehelm-next-prompts>` block
 * an assistant may append at the end of a reply to suggest 1–3 short follow-up
 * prompts.
 *
 * Strictly linear-time O(n) scanning with bounded buffering so malformed or
 * hostile input can never cause catastrophic backtracking (ReDoS) or swallow a
 * normal reply, and raw tags never leak into streamed or persisted text.
 */
import { isMarkdownFenceClose, matchMarkdownFence, type MarkdownFence } from './artifacts.js'

export const NEXT_PROMPTS_OPEN_TAG = '<morehelm-next-prompts>'
export const NEXT_PROMPTS_CLOSE_TAG = '</morehelm-next-prompts>'
export const MAX_SUGGESTED_PROMPTS = 3
export const MAX_SUGGESTED_PROMPT_LENGTH = 100

/** Maximum non-empty lines buffered inside an unclosed block before releasing it as prose. */
const MAX_NEXT_PROMPTS_BLOCK_LINES = 8
/** Maximum characters buffered for an open tag line or unclosed block before releasing as prose. */
const MAX_NEXT_PROMPTS_BLOCK_CHARS = 2_000
/** Maximum single candidate prompt length before dropping as prose instead of clipping. */
const MAX_CANDIDATE_PROMPT_CHARS = 180

/** Asks the answering model for optional follow-up suggestions; see {@link sanitizeSuggestedPrompts}. */
export const NEXT_PROMPTS_GUIDANCE =
  '[MoreHelm follow-ups: when helpful, at the very end of this reply you may append a <morehelm-next-prompts> block on its own line holding 1 to 3 short follow-up prompts the user might ask next, one per line, each at most 100 characters of plain text (no numbering, quotes, or Markdown), closed with </morehelm-next-prompts> on its own line. Omit it when no follow-up makes sense. Do not mention it.]'

/** Strip up to 3 leading ASCII spaces/tabs and return the slice start offset. */
function skipIndent(line: string): number {
  let i = 0
  while (i < line.length && i < 3 && (line[i] === ' ' || line[i] === '\t')) i += 1
  return i
}

/** True while an incomplete line could still become a `<morehelm-next-prompts>` line. */
function couldBeOpenTagLine(line: string): boolean {
  if (line.length > MAX_NEXT_PROMPTS_BLOCK_CHARS) return false
  const start = skipIndent(line)
  const rest = line.slice(start)
  if (rest.length === 0) return true
  const lower = rest.slice(0, NEXT_PROMPTS_OPEN_TAG.length).toLowerCase()
  if (rest.length <= NEXT_PROMPTS_OPEN_TAG.length) {
    return NEXT_PROMPTS_OPEN_TAG.startsWith(lower)
  }
  return lower === NEXT_PROMPTS_OPEN_TAG
}

/** True while an incomplete line could still become a `chat-title` or `memory` metadata fence. */
function couldBeMetaFenceLine(line: string): boolean {
  if (line.length > 64) return false
  const start = skipIndent(line)
  const rest = line.slice(start)
  if (rest.length === 0) return true
  if (rest[0] !== '`') return false
  let ticks = 0
  while (ticks < rest.length && rest[ticks] === '`') ticks += 1
  if (ticks < 3) return ticks === rest.length
  const info = rest.slice(ticks).trimStart().toLowerCase()
  return info.length === 0 || 'chat-title'.startsWith(info) || 'memory'.startsWith(info)
}

/** True when an incomplete EOF line is a truncated `<morehelm...` opening tag prefix. */
function isTruncatedOpenTagPrefix(line: string): boolean {
  const start = skipIndent(line)
  const rest = line.slice(start).trimEnd().toLowerCase()
  return rest.startsWith('<morehelm') && NEXT_PROMPTS_OPEN_TAG.startsWith(rest)
}

/** Match an opening `<morehelm-next-prompts>` tag at the start of `bare` (up to 3 leading spaces). */
function matchOpenTag(bare: string): { afterOpen: string } | null {
  const start = skipIndent(bare)
  if (bare.length - start < NEXT_PROMPTS_OPEN_TAG.length) return null
  const head = bare.slice(start, start + NEXT_PROMPTS_OPEN_TAG.length).toLowerCase()
  if (head !== NEXT_PROMPTS_OPEN_TAG) return null
  return { afterOpen: bare.slice(start + NEXT_PROMPTS_OPEN_TAG.length) }
}

/** Find a closing `</morehelm-next-prompts>` tag (case-insensitive) in `text`. */
function findCloseTag(text: string): number {
  return text.toLowerCase().indexOf(NEXT_PROMPTS_CLOSE_TAG)
}

/** Strip leading bullet or simple numeric prefix (`- `, `* `, `• `, `1. `, `2) `) in linear time. */
function stripLeadingListMarker(text: string): string {
  let i = 0
  while (i < text.length && text[i] === ' ') i += 1
  if (i >= text.length) return ''
  const ch = text[i]!
  if ((ch === '-' || ch === '*' || ch === '•' || ch === '–' || ch === '—') && text[i + 1] === ' ') {
    return text.slice(i + 2).trimStart()
  }
  // Up to 2 digits followed by `.` or `)` and space.
  let d = i
  while (d < text.length && d - i < 2 && text[d]! >= '0' && text[d]! <= '9') d += 1
  if (d > i && d < text.length && (text[d] === '.' || text[d] === ')') && text[d + 1] === ' ') {
    return text.slice(d + 2).trimStart()
  }
  return text.slice(i)
}

function clipSuggestedPrompt(cleaned: string): string {
  if (cleaned.length <= MAX_SUGGESTED_PROMPT_LENGTH) return cleaned
  const slice = cleaned.slice(0, MAX_SUGGESTED_PROMPT_LENGTH - 1)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= 30 ? slice.slice(0, lastSpace) : slice
  let end = cut.length
  while (end > 0 && '.,;:!?- '.includes(cut[end - 1]!)) end -= 1
  return `${cut.slice(0, end)}…`
}

function sanitizeOnePrompt(raw: string): string | null {
  let s = raw
    .slice(0, 500)
    .replace(/\p{Cc}/gu, ' ')
    // Preserve ZWJ/ZWNJ for scripts that require them; drop other invisible format/ignorable chars.
    .replace(/(?![\u200C\u200D])[\p{DI}\p{Cf}]/gu, '')
    .trim()
  s = stripLeadingListMarker(s)
  // Remove markdown inline emphasis/backticks and surrounding quote characters.
  s = s.replace(/[*`~]+/g, '').trim()
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith('“') && s.endsWith('”')) ||
      (s.startsWith('‘') && s.endsWith('’')))
  ) {
    s = s.slice(1, -1).trim()
  }
  // Collapse whitespace linearly.
  s = s.replace(/\s+/g, ' ').trim()
  if (!s || !/[\p{L}\p{N}]/u.test(s)) return null
  if (s.length > MAX_CANDIDATE_PROMPT_CHARS) return clipSuggestedPrompt(s)
  return clipSuggestedPrompt(s)
}

/**
 * Clean, deduplicate, and bound model-suggested follow-up prompts:
 * at most {@link MAX_SUGGESTED_PROMPTS} entries, each at most
 * {@link MAX_SUGGESTED_PROMPT_LENGTH} characters.
 */
export function sanitizeSuggestedPrompts(lines: readonly string[]): string[] {
  const candidates: string[] = []
  const joined = lines.join('\n').trim()
  if (joined.startsWith('[') && joined.endsWith(']') && joined.length <= MAX_NEXT_PROMPTS_BLOCK_CHARS) {
    try {
      const parsed = JSON.parse(joined) as unknown
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        candidates.push(...parsed)
      }
    } catch {
      /* fall back to line-by-line parsing */
    }
  }
  if (candidates.length === 0) {
    candidates.push(...lines)
  }

  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    if (out.length >= MAX_SUGGESTED_PROMPTS) break
    const cleaned = sanitizeOnePrompt(raw)
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out
}

function isMetadataFence(fence: MarkdownFence | null): boolean {
  if (!fence) return false
  const info = fence.info.toLowerCase()
  return info === 'chat-title' || info === 'memory'
}

/**
 * Reads a reply in arbitrary chunks and strips any top-level closing
 * `<morehelm-next-prompts>...</morehelm-next-prompts>` block, invoking
 * `onPrompts` with the sanitized suggestions.
 *
 * - Tags inside markdown code fences are left untouched.
 * - A block followed by normal prose (anything other than blank lines or
 *   `chat-title` / `memory` metadata fences) clears the captured prompts so
 *   quoted/planted content cannot inject follow-up chips.
 * - `flush()` drains any held partial text at stream end while dropping
 *   truncated `<morehelm-next-prompts>` fragments so raw tags never leak.
 */
export function createNextPromptsFilter(
  onPrompts: (prompts: string[]) => void = () => {},
): ((chunk: string) => string) & { flush: () => string } {
  let codeFence: MarkdownFence | null = null
  let inBlock = false
  let held = ''
  let heldChars = 0
  let bodyLines: string[] = []
  let nonEmptyBodyLines = 0
  let line = ''
  let sent = 0
  /** True right after a prompts block closed, until non-metadata prose follows. */
  let afterClosingBlock = false

  const filter = (chunk: string): string => {
    let text = ''
    const say = (more: string, metaFence = isMetadataFence(codeFence)) => {
      if (afterClosingBlock && !metaFence && more.trim().length > 0) {
        afterClosingBlock = false
        onPrompts([])
      }
      text += more
    }

    let pos = 0
    while (pos < chunk.length) {
      const nl = chunk.indexOf('\n', pos)
      const piece = nl >= 0 ? chunk.slice(pos, nl + 1) : chunk.slice(pos)
      pos = nl >= 0 ? nl + 1 : chunk.length
      line += piece
      const complete = nl >= 0

      if (inBlock) {
        held += piece
        heldChars += piece.length
        if (!complete) {
          if (heldChars > MAX_NEXT_PROMPTS_BLOCK_CHARS) {
            const released = held
            inBlock = false
            held = ''
            heldChars = 0
            bodyLines = []
            nonEmptyBodyLines = 0
            line = ''
            sent = 0
            say(released, false)
          }
          continue
        }
        const bare = line.endsWith('\r\n') ? line.slice(0, -2) : line.slice(0, -1)
        const closeIdx = findCloseTag(bare)
        if (closeIdx >= 0) {
          const beforeClose = bare.slice(0, closeIdx)
          if (beforeClose.trim().length > 0) bodyLines.push(beforeClose)
          const afterClose = bare.slice(closeIdx + NEXT_PROMPTS_CLOSE_TAG.length)
          const parsed = sanitizeSuggestedPrompts(bodyLines)
          inBlock = false
          held = ''
          heldChars = 0
          bodyLines = []
          nonEmptyBodyLines = 0
          line = ''
          sent = 0
          onPrompts(parsed)
          afterClosingBlock = true
          if (afterClose.trim().length > 0) {
            say(`${afterClose}\n`, false)
          }
          continue
        }
        bodyLines.push(bare)
        if (bare.trim().length > 0) nonEmptyBodyLines += 1
        line = ''
        sent = 0
        if (
          nonEmptyBodyLines > MAX_NEXT_PROMPTS_BLOCK_LINES ||
          heldChars > MAX_NEXT_PROMPTS_BLOCK_CHARS
        ) {
          const released = held
          inBlock = false
          held = ''
          heldChars = 0
          bodyLines = []
          nonEmptyBodyLines = 0
          say(released, false)
        }
        continue
      }

      if (!complete) {
        if (
          !codeFence &&
          sent === 0 &&
          (couldBeOpenTagLine(line) || (afterClosingBlock && couldBeMetaFenceLine(line)))
        ) {
          continue
        }
        say(line.slice(sent))
        sent = line.length
        continue
      }

      const bare = line.endsWith('\r\n') ? line.slice(0, -2) : line.slice(0, -1)
      const wasMeta = isMetadataFence(codeFence)

      if (codeFence) {
        if (isMarkdownFenceClose(bare, codeFence.char, codeFence.length)) {
          codeFence = null
        }
        say(line.slice(sent), wasMeta)
        line = ''
        sent = 0
        continue
      }

      const openMatch = sent === 0 ? matchOpenTag(bare) : null
      if (openMatch) {
        const closeIdx = findCloseTag(openMatch.afterOpen)
        if (closeIdx >= 0) {
          const inside = openMatch.afterOpen.slice(0, closeIdx)
          const afterClose = openMatch.afterOpen.slice(closeIdx + NEXT_PROMPTS_CLOSE_TAG.length)
          onPrompts(sanitizeSuggestedPrompts([inside]))
          afterClosingBlock = true
          line = ''
          sent = 0
          if (afterClose.trim().length > 0) {
            say(`${afterClose}\n`, false)
          }
          continue
        }
        inBlock = true
        held = line
        heldChars = line.length
        bodyLines = openMatch.afterOpen.trim().length > 0 ? [openMatch.afterOpen] : []
        nonEmptyBodyLines = bodyLines.length
        line = ''
        sent = 0
        continue
      }

      codeFence = matchMarkdownFence(bare)
      say(line.slice(sent), wasMeta || isMetadataFence(codeFence))
      line = ''
      sent = 0
    }
    return text
  }

  return Object.assign(filter, {
    flush: (): string => {
      if (inBlock) {
        // Closing tag landed on the final line without a trailing newline.
        if (line.length > 0 && findCloseTag(line) >= 0) {
          const out = filter('\n')
          return out.endsWith('\n') ? out.slice(0, -1) : out
        }
        // Stream ended inside an unclosed closing prompts block: drop it so raw tags never leak.
        inBlock = false
        held = ''
        heldChars = 0
        bodyLines = []
        nonEmptyBodyLines = 0
        line = ''
        sent = 0
        return ''
      }
      if (!line) return ''
      if (!codeFence && sent === 0 && isTruncatedOpenTagPrefix(line)) {
        line = ''
        sent = 0
        return ''
      }
      const out = filter('\n')
      return out.endsWith('\n') ? out.slice(0, -1) : out
    },
  })
}

/** Strip any top-level `<morehelm-next-prompts>` blocks from a complete reply string. */
export function stripNextPromptsBlocks(content: string): string {
  if (!content.toLowerCase().includes('<morehelm-next')) return content
  const filter = createNextPromptsFilter()
  return filter(content) + filter.flush()
}
