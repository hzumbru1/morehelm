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
 * Split a reply into its text and the lines of its closed top-level memory
 * fences. A fence quoted inside another fence stays text. One that is still
 * open (the reply is being written, or was cut off) is in neither.
 */
function splitMemoryFences(content: string): { text: string; memoryLines: string[] } {
  const text: string[] = []
  const memoryLines: string[] = []
  let open: MarkdownFence | null = null
  let body: string[] | null = null
  for (const line of content.split(/\r?\n/)) {
    if (open) {
      const closes = isMarkdownFenceClose(line, open.char, open.length)
      if (!body) text.push(line)
      else if (closes) memoryLines.push(...body)
      else body.push(line)
      if (closes) {
        open = null
        body = null
      }
      continue
    }
    open = matchMarkdownFence(line)
    body = open?.char === '`' && open.info.toLowerCase() === 'memory' ? [] : null
    if (!body) text.push(line)
  }
  return { text: text.join('\n'), memoryLines }
}

/** A reply as people should read it: without its memory fences. */
export function stripMemoryFences(content: string): string {
  if (!/memory/i.test(content)) return content
  return splitMemoryFences(content).text.trimEnd()
}

/**
 * The entries a reply suggests, without repeats. Each non-empty line may start
 * with a bullet and a `[fact]` / `[preference]` / `[context]` tag.
 */
export function extractMemoryEntries(content: string): ExtractedMemory[] {
  const results: ExtractedMemory[] = []
  const seen = new Set<string>()
  for (const rawLine of splitMemoryFences(content).memoryLines) {
    let line = rawLine.trim().replace(/^[-*•]\s+/, '').trim()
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
