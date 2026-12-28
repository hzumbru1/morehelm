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
  return createFenceFilter('memory', onFence)
}

/**
 * The same for the ```chat-title block that names a chat. `flush` returns what
 * is still held when the reply ends. A title is one line, so a block that runs
 * past two is given back as text instead of swallowing the reply. The block that
 * names the chat ends the reply: when other text follows one (a quoted page,
 * say), `onFence` is called again with no lines.
 */
export function createChatTitleFilter(
  onFence: (lines: string[]) => void = () => {},
): ((chunk: string) => string) & { flush: () => string } {
  return createFenceFilter('chat-title', onFence, 2)
}

function createFenceFilter(
  language: string,
  onFence: (lines: string[]) => void,
  maxBodyLines = Infinity,
): ((chunk: string) => string) & { flush: () => string } {
  let open: MarkdownFence | null = null
  /** The hidden block so far, as written, in case it has to be given back. */
  let held = ''
  let body: string[] | null = null
  let line = ''
  /** How much of `line` was already returned. */
  let sent = 0
  /** A title block has closed and nothing but blank lines or memory followed. */
  let last = false
  const inMemory = () => open?.info.toLowerCase() === 'memory'
  const filter = (chunk: string) => {
    let text = ''
    const say = (more: string, memory = inMemory()) => {
      if (last && !memory && more.trim()) {
        last = false
        onFence([])
      }
      text += more
    }
    for (const piece of chunk.split(/(?<=\n)/)) {
      line += piece
      const complete = line.endsWith('\n')
      if (!complete) {
        if (open ? body : /^\s{0,3}(?:`{0,2}|`{3,}[^`]*)$/.test(line)) continue
        say(line.slice(sent))
        sent = line.length
        continue
      }
      const bare = line.replace(/\r?\n$/, '')
      const hidden = body !== null
      const wasMemory = inMemory()
      if (open) {
        if (isMarkdownFenceClose(bare, open.char, open.length)) {
          if (body) {
            onFence(body)
            last = maxBodyLines !== Infinity
          }
          open = null
          body = null
        } else if (body) {
          body.push(bare)
          held += line
          if (filled(body) > maxBodyLines) {
            say(held)
            body = null
          }
        }
      } else {
        open = matchMarkdownFence(bare)
        if (open?.char === '`' && open.info.toLowerCase() === language) {
          body = []
          held = line
        }
      }
      if (!hidden && !body) say(line.slice(sent), wasMemory || inMemory())
      line = ''
      sent = 0
    }
    return text
  }
  return Object.assign(filter, {
    flush: () => {
      // A reply stopped inside the block's first line shows none of it.
      if (maxBodyLines !== Infinity && !open && /^\s{0,3}`{3,}chat(-[a-z]*)?$/i.test(line)) line = ''
      // The added line end lets the filter judge the last line.
      let text = line ? filter('\n').slice(0, -1) : ''
      if (body && filled(body) > 1 && maxBodyLines !== Infinity) {
        text += held.replace(/\n$/, '')
        body = null
      }
      return text
    },
  })
}

/** Lines that say something: not blank, not part of a half-written closing fence. */
function filled(lines: readonly string[]): number {
  return lines.filter((line) => !/^\s*`*\s*$/.test(line)).length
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
