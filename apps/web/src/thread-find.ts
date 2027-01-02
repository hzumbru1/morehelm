/**
 * Pure, regex-free case-insensitive substring search across chat thread messages.
 *
 * Uses `String.prototype.indexOf` exclusively so arbitrary user input never
 * compiles a RegExp (zero ReDoS risk).
 */

export interface SearchableThreadMessage {
  id: string
  content?: string | null
  parts?: ReadonlyArray<{ type: string; text?: string }> | null
}

export interface ThreadFindMatch {
  /** 0-based global match index across the thread. */
  index: number
  /** ID of the message containing this match. */
  messageId: string
  /** 0-based index of the message in the input list. */
  messageIndex: number
  /** Inclusive 0-based character offset within the message's searchable text. */
  start: number
  /** Exclusive 0-based character offset within the message's searchable text. */
  end: number
}

export interface ThreadFindResult {
  /** Trimmed query string that produced these matches (empty when nothing was searched). */
  query: string
  /** Ordered list of all matches across the thread. */
  matches: ThreadFindMatch[]
  /** Matches grouped by message ID for O(1) lookup while rendering rows. */
  matchesByMessage: Record<string, ThreadFindMatch[]>
}

export const DEFAULT_MAX_THREAD_MATCHES = 2_000

/**
 * Extract plain searchable text from a message. Prefers `content` when present
 * and non-empty; otherwise joins text from structured `parts`.
 */
export function extractSearchableText(message: SearchableThreadMessage): string {
  if (typeof message.content === 'string' && message.content.length > 0) {
    return message.content
  }
  if (Array.isArray(message.parts) && message.parts.length > 0) {
    const chunks: string[] = []
    for (const part of message.parts) {
      if (part && typeof part.text === 'string' && part.text.length > 0) {
        chunks.push(part.text)
      }
    }
    return chunks.join('\n')
  }
  return ''
}

/**
 * Build a case-insensitive non-overlapping substring match index across messages.
 */
export function findMatchesInThread(
  messages: readonly SearchableThreadMessage[],
  rawQuery: string,
  maxMatches: number = DEFAULT_MAX_THREAD_MATCHES,
): ThreadFindResult {
  const query = rawQuery.trim()
  if (!query || maxMatches <= 0) {
    return { query: '', matches: [], matchesByMessage: {} }
  }

  const needle = query.toLowerCase()
  const needleLen = needle.length
  const matches: ThreadFindMatch[] = []
  const matchesByMessage: Record<string, ThreadFindMatch[]> = {}

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    if (matches.length >= maxMatches) break
    const message = messages[messageIndex]
    if (!message) continue
    const text = extractSearchableText(message)
    if (!text) continue

    const haystack = text.toLowerCase()
    let pos = 0
    while (pos <= haystack.length - needleLen && matches.length < maxMatches) {
      const found = haystack.indexOf(needle, pos)
      if (found === -1) break
      const match: ThreadFindMatch = {
        index: matches.length,
        messageId: message.id,
        messageIndex,
        start: found,
        end: found + needleLen,
      }
      matches.push(match)
      let bucket = matchesByMessage[message.id]
      if (!bucket) {
        bucket = []
        matchesByMessage[message.id] = bucket
      }
      bucket.push(match)
      pos = found + needleLen
    }
  }

  return { query, matches, matchesByMessage }
}

/**
 * Clamp a match index into `[0, totalMatches - 1]`, or `-1` when there are no matches.
 */
export function clampMatchIndex(currentIndex: number, totalMatches: number): number {
  if (totalMatches <= 0) return -1
  if (currentIndex < 0) return 0
  if (currentIndex >= totalMatches) return totalMatches - 1
  return currentIndex
}

/**
 * Step forward (`+1`) or backward (`-1`) through matches with clean wrap-around.
 * Returns `-1` when `totalMatches <= 0`.
 */
export function stepMatchIndex(
  currentIndex: number,
  totalMatches: number,
  delta: 1 | -1,
): number {
  if (totalMatches <= 0) return -1
  if (currentIndex < 0 || currentIndex >= totalMatches) {
    return delta > 0 ? 0 : totalMatches - 1
  }
  return (((currentIndex + delta) % totalMatches) + totalMatches) % totalMatches
}

/**
 * Format the human-readable `N / M` counter for the find bar.
 */
export function formatMatchCounter(
  activeIndex: number,
  totalMatches: number,
  hasQuery: boolean,
): string {
  if (!hasQuery) return ''
  if (totalMatches <= 0) return '0 / 0'
  return `${clampMatchIndex(activeIndex, totalMatches) + 1} / ${totalMatches}`
}
