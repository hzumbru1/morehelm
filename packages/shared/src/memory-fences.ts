/**
 * The ```memory fence an assistant ends a reply with to suggest things to
 * remember. The hub stores its entries for approval; the web app hides the
 * fence and shows a card instead.
 */
import { MAX_MEMORY_CONTENT_LENGTH, type MemoryCategory, type UserMemory } from './index.js'
import { isMarkdownFenceClose, matchMarkdownFence, type MarkdownFence } from './artifacts.js'

export interface ExtractedMemory {
  category: MemoryCategory
  content: string
}

/**
 * A suggestion its owner has not answered. Every edit moves `updatedAt`, so a
 * learned entry that was saved and later turned off is not one.
 */
export function isPendingMemory(memory: UserMemory): boolean {
  return memory.source === 'assistant' && !memory.enabled && memory.createdAt === memory.updatedAt
}

/**
 * Reads a reply in chunks and returns each chunk without the reply's top-level
 * memory fences. A fence quoted inside another fence stays text. Text that may
 * still turn out to be the start of a memory fence is held until its line ends.
 * `onFence` gets the lines of every closed memory fence.
 */
export function createMemoryFenceFilter(
  onFence: (lines: string[]) => void = () => {},
): (chunk: string) => string {
  let open: MarkdownFence | null = null
  let body: string[] | null = null
  let line = ''
  /** How much of `line` was already returned. */
  let sent = 0
  return (chunk) => {
    let text = ''
    for (const piece of chunk.split(/(?<=\n)/)) {
      line += piece
      const complete = line.endsWith('\n')
      if (!complete) {
        if (open ? body : /^\s{0,3}(?:`{0,2}|`{3,}[^`]*)$/.test(line)) continue
        text += line.slice(sent)
        sent = line.length
        continue
      }
      const bare = line.replace(/\r?\n$/, '')
      const inMemory = body !== null
      if (open) {
        if (isMarkdownFenceClose(bare, open.char, open.length)) {
          if (body) onFence(body)
          open = null
          body = null
        } else body?.push(bare)
      } else {
        open = matchMarkdownFence(bare)
        if (open?.char === '`' && open.info.toLowerCase() === 'memory') body = []
      }
      if (!inMemory && !body) text += line.slice(sent)
      line = ''
      sent = 0
    }
    return text
  }
}

/** A reply as people should read it: without its memory fences. */
export function stripMemoryFences(content: string): string {
  if (!/memory/i.test(content)) return content
  // The added line end lets the filter judge the last line.
  return createMemoryFenceFilter()(`${content}\n`).trimEnd()
}

/** Characters nobody can see, except the ones emoji, Persian and Indic text need. */
const INVISIBLE_RE = /(?![\u200C\u200D\uFE0F])[\p{DI}\p{Cf}]/gu

/**
 * The entries a reply suggests, without repeats. Each non-empty line may start
 * with a bullet and a `[fact]` / `[preference]` / `[context]` tag.
 */
export function extractMemoryEntries(content: string): ExtractedMemory[] {
  const results: ExtractedMemory[] = []
  const seen = new Set<string>()
  const lines: string[] = []
  createMemoryFenceFilter((body) => lines.push(...body))(`${content}\n`)
  for (const rawLine of lines) {
    // People approve what they see, so nothing may hide in an entry.
    let line = rawLine.replace(INVISIBLE_RE, '').trim().replace(/^[-*•]\s+/, '').trim()
    let category: MemoryCategory = 'fact'
    const tagMatch = /^\[(fact|preference|context)\]/i.exec(line)
    if (tagMatch) {
      let rest = line.slice(tagMatch[0].length).trimStart()
      if (rest.startsWith(':')) rest = rest.slice(1).trimStart()
      if (rest.length > 0) {
        category = tagMatch[1]!.toLowerCase() as MemoryCategory
        line = rest
      }
    }
    const normalized = line.replace(/\s+/g, ' ').trim()
    if (!normalized || normalized.length > MAX_MEMORY_CONTENT_LENGTH) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    results.push({ category, content: normalized })
  }
  return results
}
